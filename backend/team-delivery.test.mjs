import test from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { HubExecution } from './execution.mjs';
import { HubStore } from './store.mjs';
import { teamCommand, teamView } from './team.mjs';

const route = {brief:'入场卡写两行，验收座位数。', route:'lead', reason:'一人统一交付'};
const stages=['draft','review','finalize','execute','supervise','approve'];
const options={roles:Object.fromEntries(stages.map(stage=>[stage,'codex'])),autoFinalize:false,sessionPolicy:'stage'};

function fixture(t) {
  const s = new HubStore(':memory:');
  t.after(()=>s.close());
  const ex=new HubExecution(s);
  s.registerProject({projectId:'p',title:'小镇'});
  s.createTask({projectId:'p',taskId:'q',title:'入场卡'});
  const view=()=>teamView(s,'p','q').turns?.at(-1);
  const send=(body,hooks)=>teamCommand(s,ex,'p','q',{requestId:randomUUID(),expectedVersion:'v1',...body},hooks);
  const discuss=(message,member='codex')=>send({action:'discuss',turnId:view()?.id ?? null,message,member});
  const finish=(member,result,fields={})=>{
    const first=ex.queue('p',member)[0];
    const run=first?.session_scope.startsWith('team:') && ex.reserveDispatch({handoffId:first.handoff_id,members:[member]});
    if (run) ex.markStarted(run.runId);
    const c=ex.claimNext('p',member,{requestId:randomUUID(),...(run && {runId:run.runId,handoffId:run.handoffId})});
    assert.ok(c?.claimId,member+' should be queued');
    const {claimId,handoffId,inputVersion}=c;
    const context=ex.readContext('p',member,{claimId,handoffId});
    const receipt=ex.finish('p',member,{requestId:randomUUID(),claimId,handoffId,inputVersion,summary:'测试',outcome:'complete',result,...fields});
    assert.ok(receipt.accepted);
    if (run) ex.markDispatchEnded(run.runId);
    return context;
  };
  const propose=(member='codex')=>{
    discuss('请核对 13 × 17 个座位',member);
    finish(member,{body:'只写两行。',execution:{...route,grants:true,member:'other',options:{delegationScope:'work'}}});
    return view().id;
  };
  return {s,ex,send,discuss,view,finish,propose};
}

test('专业协作保留确认流程，不接受自由模式设置',t=>{
  const {ex,send,propose,view}=fixture(t);
  const turnId=propose();
  assert.throws(()=>send({action:'entrust',turnId,brief:'让大家一起做',options:{management:'free'}}),/自由模式仅适用于普通对话/);
  assert.equal(ex.queue('p','codex').length,0);
  assert.ok(!view().delivery);
});

test('统筹确认后才分工，用户改动、最小授权、下级回执、原处汇总与追问连贯',t=>{
  const {s,ex,send,discuss,view,finish,propose}=fixture(t);
  const turnId=propose();
  assert.deepEqual(view().execution,route);
  assert.ok(!view().delivery);
  assert.equal(ex.queue('p','codex').length,0);
  const cmd={action:'entrust',turnId,brief:'请DeepSeek计算，再写两行。',requestId:randomUUID(),options:{delegationScope:'text',delegationBudget:2,delegationMembers:['deepseek']}};
  const delivery=send(cmd).turns[0].delivery;
  assert.equal(delivery.status,'queued');
  assert.equal(s.getTask('p','q','user').teamActivity,'统筹中');
  assert.equal(delivery.scope,'text');
  assert.equal(send(cmd).turns[0].delivery.handoffId,delivery.handoffId);
  assert.equal(ex.queue('p','codex').length,1);
  assert.throws(()=>send({...cmd,requestId:randomUUID()}),{code:'TEAM_DRAFT_UNAVAILABLE'});
  assert.throws(()=>send({action:'workflow',turnId,brief:'不可双发',options}),{code:'TEAM_DRAFT_UNAVAILABLE'});
  assert.throws(()=>send({action:'approve',turnId}),{code:'TEAM_DRAFT_UNAVAILABLE'});
  assert.throws(()=>discuss('不能抢跑'),{code:'TEAM_IN_PROGRESS'});
  assert.throws(()=>s.delegation.guardAction(delivery.handoffId,'project_read'),{code:'DELEGATION_SCOPE'});
  const first=finish('codex',{body:'核算中',delegation:{reason:'需要核算',assignments:[{member:'deepseek',instruction:'13×17'}]}});
  assert.ok(first.body.includes(cmd.brief));
  assert.equal(first.delegation.role,'lead');
  assert.equal(first.delegation.requiresApproval,false);
  assert.ok(view().delivery.delegationId);
  assert.equal(view().delivery.result,undefined);
  assert.equal(view().delivery.total,1);
  assert.equal(view().delivery.received,0);
  assert.equal(s.getTask('p','q','user').teamActivity,'已交回 0/1');
  finish('deepseek',{body:'221 个'});
  assert.equal(view().delivery.status,'summarizing');
  assert.equal(s.getTask('p','q','user').teamActivity,'汇总中');
  assert.equal(view().delivery.received,1);
  const final=finish('codex',{body:'入场卡\n座位共 221 个'});
  assert.match(final.body,/221 个/);
  assert.equal(view().delivery.status,'completed');
  assert.match(view().delivery.result,/座位共 221 个/);
  assert.equal(s.getTask('p','q','user').status,'completed');
  assert.equal(s.getTask('p','q','user').teamActivity,'已交付');
  discuss('改为一行');
  const follow=finish('codex',{body:'可以'});
  assert.match(follow.body,/座位共 221 个/);
  assert.ok(follow.team.discussion);
  discuss('再强调座位总数');
  assert.match(finish('codex',{body:'仍是 221 个'}).body,/座位共 221 个/);
  discuss('换个角度', 'deepseek');
  assert.doesNotMatch(finish('deepseek',{body:'收到'}).body,/座位共 221 个/);
});

test('确认页调整分工后可保存并恢复，旧窗口原案不能覆盖，仍只读且只派一次', t=>{
  const {s,ex,send,view,finish,discuss}=fixture(t);
  discuss('想要一个岗位');
  finish('codex',{body:'请审阅。',execution:route,teamPlan:{brief:'第一版',roles:[{name:'文案',duty:'写文案'}]}});
  const {id:turnId,proposal}=view();
  const plan={...proposal,brief:'只需三行',roles:[{...proposal.roles[0],name:'策划文案'}]};
  assert.throws(()=>send({action:'save',turnId,plan:{...plan,readOnly:false}}),/只读/);
  const saved=send({action:'save',turnId,plan});
  assert.equal(saved.savedTurnId,turnId);
  assert.deepEqual(teamView(s,'p','q').plan,plan);
  assert.equal(ex.queue('p','codex').length,0);
  assert.throws(()=>send({action:'approve',turnId}),{code:'TEAM_PLAN_UPDATED'});
  const launched=send({action:'launch',turnId,plan});
  assert.equal(launched.savedTurnId,undefined);
  assert.equal(launched.batches[0].brief,plan.brief);
  assert.equal(launched.batches[0].id,view().launchedBatchId);
  assert.equal(ex.queue('p','codex').length,1);
  assert.throws(()=>send({action:'save',turnId,plan}),{code:'TEAM_DRAFT_UNAVAILABLE'});
});

test('无需岗位也能由总策划独立交付。旧窗口、伪造授权、越级设置和换人均不能启动',t=>{
  const {s,send,view,finish,propose,discuss}=fixture(t);
  const old=propose();
  discuss('修改要求');
  finish('codex',{body:'请确认',execution:route});
  const request={action:'entrust',turnId:view().id,brief:route.brief};
  assert.throws(()=>send({...request,turnId:old}),{code:'TEAM_TURN_CHANGED'});
  assert.throws(()=>send({...request,options:{grant:true}}),{code:'TEAM_DELIVERY_INVALID'});
  for(const delegationScope of [null,'admin','constructor',{},[]]) {
    assert.throws(()=>send({...request,options:{delegationScope}}),{code:'TEAM_DELIVERY_INVALID'});
  }
  assert.throws(()=>send({...request,member:'deepseek'}),{code:'TEAM_DELIVERY_INVALID'});
  assert.throws(()=>send({...request,options:{delegationBudget:90}}),{code:'TEAM_DELIVERY_INVALID'});
  assert.throws(()=>send({...request,expectedVersion:'v0'}));
  s.delegation.available=(_project,_task,id)=>id==='codex';
  assert.throws(()=>send({...request,options:{delegationMembers:['deepseek']}}),{code:'TEAM_COLLABORATOR_UNAVAILABLE'});
  assert.ok(!view().delivery);
  send({...request,options:{delegationMode:'solo'}});
  const context=finish('codex',{body:'独立交付。'});
  assert.ok(!context.delegation);
  assert.equal(view().delivery.scope,'read');
  assert.equal(view().delivery.solo,true);
  assert.equal(view().delivery.result,'独立交付。');
});

test('DeepSeek任总策划时仍由用户审批。驳回后能继续讨论，通知保持在原收件箱',t=>{
  const {ex,send,view,finish,propose,s,discuss}=fixture(t);
  const turnId=propose('deepseek');
  send({action:'entrust',turnId,brief:'请Codex复核',options:{delegationMode:'auto'}});
  const ctx=finish('deepseek',{body:'提交申请。',delegation:{reason:'核对',assignments:[{member:'codex',instruction:'核实数量'}]}});
  assert.equal(ctx.delegation.requiresApproval,true);
  assert.equal(ex.queue('p','codex').length,0);
  assert.equal(view().delivery.status,'pending');
  s.delegation.decide('p',view().delivery.delegationId,{requestId:randomUUID(),action:'reject'});
  assert.equal(view().delivery.status,'rejected');
  discuss('简化','deepseek');
  assert.equal(view().status,'queued');
});

test('六步由已确认的原目标直接启动，执行人授权检查失败则整笔回滚。复跑不覆盖原交付',t=>{
  const {ex,send,view,finish,propose,s,discuss}=fixture(t);
  const turnId=propose();
  const body={action:'workflow',turnId,brief:'只核对席位，产出两行。',options,requestId:randomUUID()};
  assert.throws(()=>send(body,{beforeRoleChange(){throw Error('授权待确认')}}),/授权待确认/);
  assert.ok(!view().delivery);
  assert.equal(ex.queue('p','codex').length,0);
  send(body);
  assert.equal(view().delivery.workflowId,ex.workflow('p','q').workflow_id);
  assert.equal(view().delivery.step,'draft');
  assert.equal(s.getTask('p','q','user').teamActivity,'工作流进行中');
  assert.equal(send(body).turns[0].delivery.workflowId,view().delivery.workflowId);
  assert.equal(ex.queue('p','codex').length,1);
  for (const step of stages) {
    const extra={draft:{requiredChecks:['total']},review:{draftVersion:'draft'},
      finalize:{draftVersion:'draft',requiredChecks:['total']},execute:{planVersion:'finalize'},
      supervise:{planVersion:'finalize',artifactVersion:'execute',passedChecks:['total']},
      approve:{planVersion:'finalize',artifactVersion:'execute'}}[step];
    s.publishEvidence({projectId:'p',taskId:'q',inputVersion:'v1',id:step,name:step+'.txt',mediaType:'text/plain',bytes:'核对数量'});
    const ctx=finish('codex',{body:'通过-'+step},{evidenceIds:[step],...extra});
    assert.equal(ctx.step,step);
    if (step==='draft') assert.ok(ctx.body.includes(body.brief));
  }
  const result=view().delivery;
  assert.equal(result.status,'completed');
  assert.equal(result.result,'通过-approve');
  discuss('补充一行');
  const ctx=finish('codex',{body:'这次直接交付。',execution:route});
  assert.match(ctx.body,/通过-approve/);
  send({action:'entrust',turnId:view().id,brief:'补充',options:{delegationScope:'text'}});
  finish('codex',{body:'交办',delegation:{reason:'计算',assignments:[{member:'deepseek',instruction:'核算'}]}});
  finish('deepseek',{body:'一行'});
  finish('codex',{body:'新版一行'});
  assert.equal(view().delivery.result,'新版一行');
  discuss('最后检查');
  finish('codex',{body:'终审',execution:route});
  send({...body,turnId:view().id,requestId:randomUUID()});
  assert.equal(teamView(s,'p','q').turns[0].delivery.result,'通过-approve');
  assert.equal(view().delivery.status,'active');
});
