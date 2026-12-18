import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {HubStore} from './store.mjs';
import {HubExecution} from './execution.mjs';
import {teamView,teamCommand} from './team.mjs';
import {projectRosters,changeRoster} from './team-staffing.mjs';

const roster={name:'开场评审',roles:[{name:'剧情',member:'deepseek',duty:'保持人物性格。'},{name:'玩法',duty:''}],parallelism:2};
const execution={brief:'用两句话评审。',route:'roles'};
function fixture(t){
  const s=new HubStore(':memory:');
  t.after(()=>s.close());
  const ex=new HubExecution(s);
  for (const id of ['p','other']) s.registerProject({projectId:id,title:id});
  const save=(body,project='p')=>changeRoster(s,project,{requestId:randomUUID(),...body});
  const tasks=()=>{for(const id of ['one','two']) s.createTask({projectId:'p',taskId:id,title:'小镇'+id});};
  const send=(body,task='one',hooks)=>teamCommand(s,ex,'p',task,{requestId:randomUUID(),expectedVersion:'v1',...body},hooks);
  const view=()=>teamView(s,'p','one').turns.at(-1);
  function finish(member,result) {
    const item=ex.queue('p',member)[0];
    assert.ok(item,member);
    const run=ex.reserveDispatch({handoffId:item.handoff_id,members:[member]});
    ex.markStarted(run.runId);
    const {claimId,handoffId,inputVersion}=ex.claimNext('p',member,{requestId:randomUUID(),runId:run.runId,handoffId:run.handoffId});
    const context=ex.readContext('p',member,{claimId,handoffId});
    const receipt=ex.finish('p',member,{requestId:randomUUID(),claimId,handoffId,inputVersion,summary:'已核对',outcome:'complete',result});
    assert.ok(receipt.accepted);
    ex.markDispatchEnded(run.runId);
    return context;
  }
  return {s,save,send,tasks,view,finish,ex};
}
const ask={action:'discuss',member:'codex',message:'把开场收成两句。',turnId:null,staffing:roster};

test('项目先存任意多套岗位，不创建事项，不夹带目标、授权、模型指令或另一个项目的数据',t=>{
  const {s,save}=fixture(t);
  const initial={action:'save',roster,requestId:randomUUID()};
  const [first]=save(initial).rosters;
  assert.equal(first.revision,1);
  assert.deepEqual(save(initial).rosters,[first]);
  assert.equal(s.db.prepare('select count(*) n from tasks').get().n,0);
  assert.deepEqual(projectRosters(s,'other'),{rosters:[]});
  const ref={id:first.id,revision:first.revision};
  const next={...initial,requestId:randomUUID(),...ref,roster:{...roster,name:'第一轮'}};
  assert.throws(()=>save(next,'other'),{code:'TEAM_ROSTER_CHANGED'});
  const [edited]=save(next).rosters;
  assert.equal(edited.revision,2);
  assert.equal(edited.name,'第一轮');
  assert.throws(()=>save({...next,requestId:randomUUID()}),{code:'TEAM_ROSTER_CHANGED'});
  assert.throws(()=>save({action:'remove',...ref}),{code:'TEAM_ROSTER_CHANGED'});
  assert.throws(()=>save({action:'save',roster:next.roster}),{code:'TEAM_ROSTER_NAME_TAKEN'});
  const [a,b]=roster.roles;
  for (const invalid of [{brief:'旧目标'},{roles:[a,{...a,name:' 剧情 '}]},{roles:[{...a,grant:'work'}]},
    {roles:[{...b,member:'workbuddy'}]},{roles:[{...b,member:'antigravity'}]},{roles:[{...b,model:'x'}]},
    {roles:[{...b,name:'总策划'}]},{roles:[]},{parallelism:9},{name:' '}]) {
    assert.throws(()=>save({action:'save',roster:{...roster,...invalid}}),{code:'INVALID_TEAM_ROSTER'});
  }
  assert.deepEqual(save({action:'remove',id:first.id,revision:2}).rosters,[]);
  assert.deepEqual(save(initial).rosters,[]);
  assert.equal(s.db.prepare('select count(*) n from handoffs').get().n,0);
});

test('混合岗位只发给负责人，指定人和职责锁定，留空的由负责人补齐，确认一次后收齐再汇总',t=>{
  const {save,send,tasks,finish,view,ex,s}=fixture(t);
  const [original]=save({action:'save',roster}).rosters;
  tasks();
  send(ask);
  assert.equal(ex.queue('p','deepseek').length,0);
  save({action:'remove',id:original.id,revision:1});
  const ctx=finish('codex',{execution,body:'两岗。',teamPlan:{brief:'擅改',roles:[
    {name:'玩法',assignee:'codex',model:'foreign',effort:'xhigh',duty:'给出可选解法。'},
    {name:'剧情',assignee:'codex',duty:'擅改原职责。'},{name:'外加',duty:'不应出现。',assignee:'codex'}]}});
  assert.match(ctx.body,/assignee/);
  assert.deepEqual(ctx.team.staffing.roles,roster.roles);
  const {id:turnId,proposal,staffing}=view();
  assert.deepEqual(staffing,roster);
  assert.deepEqual(projectRosters(s,'p').rosters,[]);
  assert.equal(teamView(s,'p','two').plan,null);
  assert.deepEqual(proposal.roles.map(({id,...x})=>x),[roster.roles[0],{name:'玩法',member:'codex',duty:'给出可选解法。'}]);
  assert.equal(proposal.brief,execution.brief);
  assert.equal(proposal.readOnly,true);
  assert.equal(proposal.coordinator.member,'codex');
  assert.equal(ex.queue('p','deepseek').length,0);
  assert.equal(ex.queue('p','codex').length,0);
  const command={action:'approve',turnId,requestId:randomUUID()};
  const {batches:[batch]}=send(command);
  assert.equal(batch.items.length,3);
  assert.equal(send(command).batches.length,1);
  assert.throws(()=>send({...command,requestId:randomUUID()}),{code:'TEAM_DRAFT_UNAVAILABLE'});
  assert.throws(()=>send({action:'entrust',turnId,brief:'重复派单'}),{code:'TEAM_DRAFT_UNAVAILABLE'});
  const first=finish('codex',{body:'谜题可跳过。'});
  assert.equal(first.team.name,'玩法');
  assert.equal(ex.queue('p','codex').length,0);
  finish('deepseek',{body:'角色有动机。'});
  const summary=finish('codex',{body:'二者兼容。'});
  assert.equal(summary.team.results.length,2);
  assert.equal(teamView(s,'p','one').batches[0].status,'completed');
  assert.equal(view().launchedBatchId,batch.id);
});

test('无预设也能由总策划提出跨助手分工。未获准的建议不能变成可派发岗位',t=>{
  const {tasks,send,finish,view}=fixture(t);
  tasks();
  send({...ask,staffing:null},'one',{candidates:['deepseek','codex']});
  const teamPlan={brief:'只交一项',roles:[{name:'核算',assignee:'deepseek',duty:'核对总数。',member:'codex',model:'ignored'}]};
  finish('codex',{teamPlan});
  assert.equal(view().proposal.roles[0].member,'deepseek');
  assert.ok(!view().proposal.roles[0].model);
  send({...ask,turnId:view().id,staffing:null},'one',{candidates:['codex']});
  finish('codex',{teamPlan});
  assert.equal(view().proposal,undefined);
  assert.deepEqual(view().pendingStaffing.roles,[{name:'核算',duty:'核对总数。'}]);
  assert.throws(()=>send({action:'approve',turnId:view().id}),{code:'TEAM_DRAFT_UNAVAILABLE'});
  send({...ask,turnId:view().id,staffing:{...roster,roles:[roster.roles[0]]}});
  finish('codex',{execution});
  assert.equal(view().proposal.roles[0].member,'deepseek');
  assert.equal(view().proposal.roles[0].duty,roster.roles[0].duty);
});

test('十六个长岗位和用户刚编辑的长目标走专门的讨论上下文，不挤掉提问、不把问题认成执行指令',t=>{
  const {tasks,send,finish,view}=fixture(t);
  tasks();
  const staffing={roles:Array.from({length:16},(_,i)=>({name:'岗位'+i,duty:'甲'.repeat(2000)})),parallelism:8};
  const staffingGoal='乙'.repeat(8000);
  send({...ask,staffing,message:'问'.repeat(4000),staffingGoal});
  const context=finish('codex',{body:'还需要什么？'});
  assert.equal(view().proposal,undefined);
  assert.equal(view().staffingGoal,staffingGoal);
  assert.equal(context.team.staffing.goal,staffingGoal);
  assert.deepEqual(context.team.staffing.roles,staffing.roles);
  assert.ok(context.body.length<=16000);
});
