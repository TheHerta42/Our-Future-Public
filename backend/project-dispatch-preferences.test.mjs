import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {HubStore} from './store.mjs';
import {HubExecution} from './execution.mjs';
import {parallelPlan} from './parallel-dispatch.mjs';

function setup(t,excludedMembers=[]) {
  const store=new HubStore(':memory:');
  const execution=new HubExecution(store);
  t.after(()=>store.close());
  store.registerProject({projectId:'pro',title:'工作室',excludedMembers});
  store.createTask({projectId:'pro',taskId:'one',title:'示例剧本',currentOwner:'user'});
  const task=()=>store.getTask('pro','one','user');
  const project=()=>store.getProject('pro','user');
  const send=(recipient,more={})=>store.send('pro','one','user',{
    kind:'quick_dispatch',text:'请写一段文字',requestId:randomUUID(),recipient,management:'free',
    expectedVersion:'v1',expectedRevision:task().revision,...more});
  const setScope=soloScope=>store.editTask('pro','one',{expectedRevision:task().revision,soloScope});
  const group=(members,more={})=>parallelPlan(store,'pro','one',{kind:'parallel_dispatch',
    members,management:'free',text:'拆分处理',requestId:randomUUID(),expectedVersion:'v1',expectedRevision:task().revision,...more});
  const setTeam=members=>store.editProject('pro',{expectedRevision:project().revision,excludedMembers:members});
  return {store,execution,task,project,send,setScope,setTeam,group};
}

test('project exclusions cover direct messages, parallel fanout, defaults and delegation without deleting membership',t=>{
  const {store,project,send,setTeam,group}=setup(t,['deepseek','workbuddy-intl']);
  const blocked={code:'PROJECT_MEMBER_EXCLUDED'};
  assert.equal(project().activeMembers.includes('deepseek'),false);
  assert.ok(store.projectMembers('pro').includes('deepseek'));
  assert.equal(project().recentTaskTitle,'示例剧本');
  assert.equal(store.getProject('pro','codex').recentTaskTitle,undefined);
  assert.throws(()=>send('deepseek'),blocked);
  assert.throws(()=>group(['codex','deepseek']),blocked);
  assert.throws(()=>group(['codex','workbuddy-intl']),blocked);
  assert.throws(()=>store.createTask({projectId:'pro',taskId:'two',title:'新建',currentOwner:'deepseek'}),blocked);
  assert.equal(store.timeline('pro','one').length,0);
  const {handoffId}=send('codex');
  const context=store.delegation.context(handoffId,'pro','one','codex');
  assert.ok(context.candidates.length);
  assert.ok(!context.candidates.some(c=>c.member==='deepseek'));
  const prev=project();
  assert.throws(()=>setTeam(['codex']),{code:'MEMBER_HAS_ASSIGNMENTS'});
  assert.throws(()=>setTeam(['unknown']),{code:'INVALID_MEMBER'});
  assert.equal(project().revision,prev.revision);
  assert.ok(setTeam([]).activeMembers.includes('deepseek'));
  assert.throws(()=>store.editProject('pro',{excludedMembers:['deepseek'],expectedRevision:prev.revision}),{code:'STALE_VERSION'});
  assert.ok(send('deepseek').handoffId);
});

test('solo persists per task, may only narrow the default and is immutable on past assignments',t=>{
  const {store,send,task,setScope,group}=setup(t);
  const old=task();
  assert.equal(setScope('read').soloScope,'read');
  assert.throws(()=>store.editTask('pro','one',{expectedRevision:old.revision,soloScope:null}),{code:'STALE_VERSION'});
  assert.throws(()=>setScope('admin'),{code:'INVALID_SOLO_SCOPE'});
  assert.throws(()=>group(['codex','gemini']),{code:'SOLO_TASK'});
  for(const [member,asked,grant] of [['codex','work','read'],['deepseek','text','text'],['antigravity',undefined,'read']]) {
    const {handoffId:id}=send(member,{delegationMode:'auto',delegationScope:asked,dualCloud:true});
    const desk=store.delegation;
    assert.equal(desk.origin(id).policy,'solo');
    assert.equal(desk.access(id),grant);
    assert.equal(desk.context(id,'pro','one',member)?.candidates?.length ?? 0,0);
    assert.throws(()=>desk.guardAction(id,'project_write'),{code:'DELEGATION_SCOPE'});
  }
  store.createTask({projectId:'pro',taskId:'two',title:'其他事项'});
  assert.equal(store.getTask('pro','two').soloScope,null);
  assert.equal(setScope(null).soloScope,null);
  assert.equal(store.db.prepare("SELECT count(*) n FROM delegate_origins WHERE policy='solo'").get().n,3);
  const next=send('gemini');
  assert.equal(store.delegation.origin(next.handoffId).policy,'auto');
});

test('a receipt exposes the Unicode character count only to the operator, never the private body in public events',t=>{
  const {store,execution,send}=setup(t);
  const {handoffId}=send('codex');
  const claim=execution.claimNext('pro','codex',{requestId:randomUUID()});
  const body='第一幕🎬\n台词：回家。';
  const accepted=execution.finish('pro','codex',{...claim,requestId:randomUUID(),outcome:'complete',
    summary:'剧本已交',result:{body}});
  assert.ok(accepted.accepted);
  const receipt=actor=>store.timeline('pro','one',actor).find(e=>e.eventType==='receipt');
  assert.equal(receipt('user').receiptPreview.bodyLength,[...body].length);
  assert.equal(receipt('codex')?.receiptPreview?.bodyLength,undefined);
  assert.ok(!JSON.stringify(receipt('user')).includes('台词'));
  const data=store.handoff('pro','user',handoffId,'user',{taskId:'one'});
  assert.equal(data.receipt.body,body);
  assert.equal(data.receipt.receiptId,receipt('user').receiptPreview.receiptId);
  assert.throws(()=>store.handoff('pro','user',handoffId,'user',{taskId:'other'}),{code:'HANDOFF_NOT_FOUND'});
});
