import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkBuddyDeliveries } from './workbuddy-deliveries.mjs';
import { createReadback } from './workbuddy-readback.mjs';
import { startLocalWorkBuddy } from './workbuddy-local.mjs';
import { HubStore } from './store.mjs';
import { HubExecution } from './execution.mjs';
import { CasualChat } from './casual-chat.mjs';
import { mcpResponse } from './rpc.mjs';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { ProjectOperations } from './project-operations.mjs';
import { dispatchParallel } from './parallel-dispatch.mjs';
import { containsSensitiveContent } from './runtime/gemini-web-driver.mjs';

function setup(t,file=':memory:') {
  const store = new HubStore(file);
  const ex=new HubExecution(store);
  const desk=store.delegation;
  const chat=desk.chat=new CasualChat(store,{responders:['codex','antigravity','deepseek'].map(member=>({member}))});
  store.registerProject({projectId:'p',title:'demo'});
  store.createTask({projectId:'p',taskId:'q',title:'你好'});
  function tell(member='codex', options={}) {
    return store.send('p','q','user',{requestId:randomUUID(),kind:'assignment',recipient:member,summary:'测试调度',
      body:'请让两位同事各答一个字，收齐汇总。',visibility:'public',...options});
  }
  function done(member,delegation, body='甲',outcome='complete',review,reportedModel){
   const c=ex.claimNext('p',member,{requestId:randomUUID(),...(reportedModel && {reportedModel})});
   if (!c) throw Error('not queued: '+member);
   const {claimId,handoffId,inputVersion}=c;
   const context=ex.readContext('p',member,{claimId,handoffId});
   const input={requestId:randomUUID(),claimId,handoffId,inputVersion,summary:body,result:{body,...(review&&{review}),...(delegation&&{delegation})},outcome};
   const receipt=ex.finish('p',member,input);
   return {receipt,input,context};
  }

  t.after(()=>store.close());
  const decide=(batch,action,body={})=>desk.decide('p',batch.id,{requestId:randomUUID(),action,...body});
  return {store,ex,desk,chat,tell,done,decide};
}
const plan=(...members)=>({reason:'交叉检查',assignments:members.map(member=>typeof member==='string'?{member,instruction:member+'请回一字'}:member)});

function directFree(store,options={}) {
  return dispatchParallel(store,'p','q',{kind:'parallel_dispatch',management:'free',requestId:randomUUID(),
    expectedVersion:'v1',expectedRevision:store.getTask('p','q').revision,
    text:'请合作完成一个小游戏',members:['antigravity','deepseek'],reviewer:'codex',
    duties:{antigravity:'写剧情',deepseek:'设计数值',codex:'制作游戏'},...options});
}

function finishWithFiles(store,ex,member,extraIds=[]) {
  const c=ex.claimNext('p',member,{requestId:randomUUID()});
  const {projectId,handoffId,claimId,inputVersion}=c;
  const submit=(name,fields)=> {
    const args={projectId,handoffId,claimId,inputVersion,name,requestId:randomUUID(),...fields};
    const r=mcpResponse({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'submit_evidence',arguments:args}},
      {member},store,ex).result;
    assert.ok(!r.isError,r.content[0].text);
    return r.structuredContent.id;
  };
  const doc=submit('规划.md',{text:'原始图文规划',mimeType:'text/markdown'});
  const data=submit('图.bin',{contentBase64:'AP//',mimeType:'application/octet-stream'});
  const draft=submit('草稿.txt',{text:'不公开',mimeType:'text/plain'});
  const input={requestId:randomUUID(),claimId,handoffId,inputVersion,outcome:'complete',
    result:{body:'以附件为准。'},summary:'计划已交付',evidenceIds:[doc,data,doc,...extraIds]};
  ex.finish('p',member,input);
  return {doc,data,draft,input};
}
function oneStep(store,scope='work') {
  return directFree(store,{text:'请Codex制定规划，Antigravity接手执行',members:['codex'],reviewer:'antigravity',
    delegationScope:scope,duties:{codex:'整理规划',antigravity:'审核后执行'}});
}

test('自由接力只移交本轮主动交付的附件，收件人凭当前领取可核对原文和二进制',t=>{
  const {store,ex,desk}=setup(t);
  const unrelated=store.publishEvidence({projectId:'p',taskId:'q',inputVersion:'v1',id:randomUUID(),
    name:'本事项的其他文件.md',bytes:'不能自动转交'}).id;
  const {batchId}=oneStep(store);
  const {doc,data,draft,input}=finishWithFiles(store,ex,'codex',[unrelated]);
  ex.finish('p','codex',input);
  const lead=ex.claimNext('p','antigravity',{requestId:randomUUID()});
  const context=ex.readContext('p','antigravity',lead);
  assert.deepEqual(context.evidence.map(e=>e.id),[doc,data]);
  assert.equal(lead.handoffId,desk.batch(batchId).summary_id);
  assert.deepEqual(desk.list()[0].handoverFiles,['规划.md','图.bin']);
  assert.match(context.delegation.instruction,/read_evidence/);
  assert.equal(store.evidence('p',doc,'antigravity',lead.handoffId).bytes.toString(),'原始图文规划');
  assert.equal(store.evidence('p',data,'antigravity',lead.handoffId).bytes.toString('base64'),'AP//');
  for(const id of [draft,unrelated]) assert.throws(()=>store.evidence('p',id,'antigravity',lead.handoffId),{code:'FORBIDDEN'});
  assert.equal(ex.queue('p','antigravity').length,0);
});

test('旧版空附件待拍板，在用户原单继续时找回已签收计划并保留权限、档位和原记录',t=>{
  const {store,ex,desk,done}=setup(t);
  const {batchId}=oneStep(store,'read');
  const {doc,data}=finishWithFiles(store,ex,'codex');
  const id=desk.batch(batchId).summary_id;
  store.db.prepare("UPDATE handoffs SET evidence_ids='[]',effort_override='medium' WHERE handoff_id=?").run(id);
  const prior=done('antigravity',null,'没看到附件','decision');
  assert.deepEqual(prior.context.evidence,[]);
  assert.equal(desk.list()[0].awaitingDecision,true);
  assert.equal(desk.list()[0].handoverFiles,undefined);
  const control={requestId:randomUUID(),action:'resolve_handoff_decision',handoffId:id,
    receiptId:prior.receipt.receiptId,resolution:'continue',note:'确认继续',expectedVersion:'v1'};
  const answer=ex.control('p','q','user',control);
  assert.equal(ex.control('p','q','user',control).nextHandoffId,answer.nextHandoffId);
  assert.throws(()=>ex.control('p','q','user',{...control,requestId:randomUUID()}),{code:'handoff_decision_unavailable'});
  assert.equal(ex.getHandoff('p',id).evidence_ids,'[]');
  assert.equal(ex.getHandoff('p',answer.nextHandoffId).effort_override,'medium');
  assert.equal(desk.batch(batchId).summary_id,answer.nextHandoffId);
  assert.equal(desk.list()[0].awaitingDecision,undefined);
  assert.deepEqual(desk.list()[0].handoverFiles,['规划.md','图.bin']);
  assert.equal(desk.batch(batchId).state,'summarizing');
  assert.equal(ex.queue('p','codex').length,0);
  const delivered=done('antigravity',null,'已交付');
  assert.deepEqual(delivered.context.evidence.map(e=>e.id),[doc,data]);
  assert.equal(delivered.context.delegation.scope,'read');
  assert.equal(delivered.context.decisionReply.note,'确认继续');
  assert.equal(desk.list()[0].state,'completed');
  assert.equal(desk.list()[0].summary,'已交付');
  assert.equal(ex.queue('p','antigravity').length,0);
});

test('仅文字的自由接力在交接、拍板后都不能获得文件权限或调用其他项目工具',t=>{
  const {store,ex,desk,done}=setup(t);
  oneStep(store,'text');
  finishWithFiles(store,ex,'codex');
  const first=done('antigravity',null,'请确认','decision');
  assert.deepEqual(first.context.evidence,[]);
  const reply=ex.control('p','q','user',{requestId:randomUUID(),action:'resolve_handoff_decision',
    handoffId:first.input.handoffId,receiptId:first.receipt.receiptId,resolution:'continue',expectedVersion:'v1'});
  assert.throws(()=>desk.guardAction(reply.nextHandoffId,'project_read'),{code:'DELEGATION_SCOPE'});
  assert.deepEqual(done('antigravity',null,'继续').context.evidence,[]);
});

test('同一助手另一单的附件不能借本单的回执编号转交，已损坏的快照不放行',t=>{
  const {store,ex,tell}=setup(t);
  tell('codex');
  const first=finishWithFiles(store,ex,'codex');
  oneStep(store);
  const {doc,data}=finishWithFiles(store,ex,'codex',[first.doc,first.draft]);
  const lead=ex.claimNext('p','antigravity',{requestId:randomUUID()});
  assert.deepEqual(ex.readContext('p','antigravity',lead).evidence.map(e=>e.id),[doc,data]);
  const h=ex.getHandoff('p',lead.handoffId);
  store.db.prepare("UPDATE evidence SET bytes=? WHERE evidence_id=?").run(Buffer.from('换版'),doc);
  assert.deepEqual(store.delegation.decisionEvidence({...h,evidence_ids:'[]'}),[data]);
});

test('自由接力按各自分工交付，负责人保留项目能力、可再安排一阶段，旧回执重放不重复派发',t=>{
  const {store,desk,ex,done}=setup(t);
  const {batchId}=directFree(store);
  const root=()=>desk.list().find(x=>x.id===batchId);
  const first=done('antigravity',null,'春天里');
  assert.match(first.context.body,/写剧情/);
  assert.doesNotMatch(first.context.body,/设计数值/);
  assert.equal(root().reserved,1);
  const other=done('deepseek',null,'10 颗星');
  assert.match(other.context.body,/设计数值/);
  const follow=done('codex',plan({member:'antigravity',instruction:'补写对白',scope:'read',difficulty:'hard'},
    {member:'deepseek',instruction:'验证奖励',difficulty:'light'}),'已做好框架');
  assert.match(follow.context.body,/制作游戏.*春天里.*10 颗星/s);
  assert.doesNotMatch(follow.context.body,/列出共识|不再转派/);
  assert.equal(follow.context.delegation.role,'continue');
  assert.equal(follow.context.delegation.scope,'work');
  ex.finish('p','codex',follow.input);
  assert.equal(root().state,'summarizing');
  assert.equal(root().used,5);
  assert.equal(root().reserved,1);
  assert.equal(ex.queue('p','antigravity').length,1);
  assert.equal(desk.list().find(x=>x.id===root().continuation).takeover,true);
  done('antigravity',null,'欢迎你');
  assert.equal(ex.queue('p','codex').length,0);
  done('deepseek',null,'可行');
  const last=done('codex',null,'交付最终版本');
  assert.match(last.context.body,/制作游戏.*已做好框架.*春天里.*10 颗星.*欢迎你.*可行/s);
  assert.equal(last.context.body.split('春天里').length,2);
  assert.ok(last.context.body.length<=16000);
  assert.equal(root().summary,'交付最终版本');
  assert.equal(root().state,'completed');
  assert.equal(root().used,6);
  assert.equal(root().reserved,0);
  assert.equal(desk.list().length,2);
});

test('DeepSeek和Gemini可直接互助，嵌套接回后再安排，祖先不能被逆向调用',t=>{
  const {desk,tell,done,ex}=setup(t);
  tell('deepseek',{management:'free',delegationScope:'read'});
  const first=done('deepseek',plan('gemini'));
  assert.equal(first.context.delegation.requiresApproval,false);
  const cloud=done('gemini',plan('antigravity','codex'));
  assert.equal(cloud.context.delegation.requiresApproval,false);
  assert.ok(!cloud.context.delegation.candidates.some(a=>a.member==='deepseek'));
  done('antigravity',null,'编辑');
  done('codex',null,'开发');
  done('gemini',plan({member:'codex',instruction:'再做一次最终校验'}),'复核中');
  assert.equal(ex.queue('p','deepseek').length,0);
  done('codex',null,'校验完成');
  done('gemini',null,'一切正常');
  const last=done('deepseek',null,'交付');
  assert.match(last.context.body,/一切正常/);
  assert.ok(desk.list().every(b=>b.state==='completed'));
});

test('自由模式遵守先问我、撤销、局部权限、保留接手名额和重复调用限制',t=>{
  const {desk,tell,done,decide,ex}=setup(t);
  tell('deepseek',{management:'free',delegationMode:'ask',delegationScope:'text'});
  done('deepseek',plan('codex'));
  const ask=desk.list()[0];
  assert.equal(ask.state,'pending');
  assert.equal(ex.queue('p','codex').length,0);
  decide(ask,'approve');
  assert.throws(()=>desk.guardAction(desk.list()[0].assignments[0].id,'project_read'));
  decide(ask,'revoke');
  tell('codex',{management:'free',delegationBudget:2});
  done('codex',plan('deepseek'));
  const worker=done('deepseek',plan('gemini'));
  assert.equal(worker.context.delegation.maxAssignments,0);
  assert.equal(ex.queue('p','gemini').length,0);
  done('codex',null,'完成');
  tell('codex',{management:'free'});
  done('codex',plan('antigravity'));
  done('antigravity',null,'故事');
  done('codex',plan('antigravity'));
  assert.equal(ex.queue('p','antigravity').length,0);
  assert.ok(desk.list().some(x=>x.state==='rejected' && /相同/.test(x.note)));
});

test('人物卡仅给协作者匹配字段，约束自动接单难度与模型，显式点名优先，不跨项目借用模型权限',t=>{
  const {desk,tell,done,ex,store}=setup(t);
  const cards=desk.cards;
  assert.equal(cards.list().length,6);
  const {card}=cards.get('antigravity');
  card.skills='双语对白';
  card.style='给我自己的要求';
  card.tiers={hard:{model:'editor-pro',effort:'high'}};
  const input={member:'antigravity',revision:0,card};
  cards.save(input);
  assert.throws(()=>cards.save(input),{code:'CARD_CHANGED'});
  const fish=cards.get('deepseek').card;
  cards.save({member:'deepseek',revision:0,card:{...fish,invite:false}});
  tell('codex',{management:'free'});
  const lead=done('codex',plan({member:'antigravity',instruction:'创作',difficulty:'hard'}));
  assert.doesNotMatch(JSON.stringify(lead.context.delegation),/给我自己的要求/);
  assert.match(JSON.stringify(lead.context.delegation),/双语对白/);
  assert.ok(!lead.context.delegation.candidates.some(c=>c.member==='deepseek'));
  const [a]=desk.list()[0].assignments;
  assert.equal(a.choice.modelSource,'card');
  assert.equal(ex.getHandoff('p',a.id).requested_model,'editor-pro');
  assert.equal(ex.getHandoff('p',a.id).effort_override,'high');
  const own=done('antigravity',null,'好了','complete',undefined,'editor-pro');
  assert.equal(own.context.delegation.profile.style,card.style);
  done('codex',null,'好');
  const {batchId}=directFree(store,{models:{antigravity:'human'},efforts:{antigravity:'low'},difficulty:{antigravity:'hard'}});
  const [manual]=desk.list().find(x=>x.id===batchId).assignments;
  assert.equal(manual.choice.modelSource,'message');
  assert.equal(manual.choice.model,'human');
  assert.equal(manual.choice.effort,'low');
});

test('自动强度只采用实际提供的低中高，缺档退回客户端，用户设置和事项设置优先',t=>{
  const {desk,tell,done,ex}=setup(t);
  tell('deepseek',{management:'free'});
  done('deepseek',plan({member:'codex',instruction:'实现',difficulty:'hard'}));
  const job=ex.reserveDispatch({members:['codex']});
  const cards=desk.cards,choice=cards.choice(job.handoffId);
  assert.equal(choice.effortSource,'auto');
  cards.tune(job,choice,{defaultModel:'test',reasoning:[{model:'test',levels:['low','high','ultra']}]});
  assert.equal(job.reasoningEffort,'high');
  assert.equal(ex.getHandoff('p',job.handoffId).effort_override,'high');
  const preferred=cards.choose('codex','light',{member_models:'{"codex":"test"}',member_efforts:'{"codex":"persistent"}'});
  assert.equal(preferred.effort,'persistent');
  assert.equal(preferred.modelSource,'task');
  assert.equal(preferred.effortSource,'task');
});


test('未完整交付不会被标成完成，撤回下一阶段仅停止未交回的分支',t=>{
  const {desk,store,done,decide,ex}=setup(t);
  const {batchId}=directFree(store);
  done('antigravity',null,'初稿'); done('deepseek',null,'核对');
  done('codex',plan('deepseek'),'还要复核');
  const stage=desk.list().find(x=>x.parent===batchId);
  decide(stage,'revoke');
  assert.equal(ex.queue('p','deepseek').length,0);
  const root=desk.list().find(x=>x.id===batchId);
  assert.equal(root.state,'partial');
  assert.match(root.note,/下一阶段/);
  assert.equal(root.assignments[0].answer,'初稿');
  assert.equal(root.assignments[1].answer,'核对');
});

test('点名时选择的模型和档位覆盖同一批次的再次邀请，不影响别的消息',t=>{
  const {desk,store,done,ex}=setup(t);
  const {batchId}=directFree(store,{models:{deepseek:'selected-model'},efforts:{deepseek:'low'}});
  done('antigravity',null,'初稿'); done('deepseek',null,'统计','complete',undefined,'selected-model');
  done('codex',plan({member:'deepseek',instruction:'校验',difficulty:'hard'}),'校验中');
  const stage=desk.list().find(x=>x.parent===batchId);
  const handoff=ex.getHandoff('p',stage.assignments[0].id);
  assert.equal(handoff.requested_model,'selected-model');
  assert.equal(handoff.effort_override,'low');
  assert.equal(stage.assignments[0].choice.modelSource,'message');
});

test('自由模式下带文件只投原始文本，不会把附件自动传给第三人',t=>{
  const {desk,store,done,ex}=setup(t);
  const permissions={directory:()=>'dir',projectOperations:{readProjectFile:()=>({path:'a.md',text:'只给点名者的材料',sha256:'00'})}};
  const req={kind:'parallel_dispatch',requestId:randomUUID(),management:'free',expectedVersion:'v1',expectedRevision:store.getTask('p','q').revision,
    text:'@Antigravity → @Codex 据此撰写一段引言',members:['antigravity'],reviewer:'codex',directory:'dir',projectFiles:['a.md']};
  dispatchParallel(store,'p','q',req,permissions,containsSensitiveContent);
  const worker=done('antigravity',plan('deepseek'),'已提取内容');
  assert.match(worker.context.body,/只给点名者的材料/);
  assert.equal(worker.context.delegation.maxAssignments,0);
  const lead=done('codex',plan('deepseek'),'引言');
  assert.doesNotMatch(lead.context.body,/只给点名者的材料/);
  assert.equal(lead.context.delegation.scope,'text');
  assert.equal(ex.queue('p','deepseek').length,0);
  assert.equal(desk.list().length,1);
});

test('独立日常聊天可自由接力，仅传文字，先派后报涵盖DeepSeek',t=>{
  const {desk,chat}=setup(t);
  const posted=chat.post('p',{recipient:'deepseek',management:'free',delegationBudget:5,requestId:randomUUID(),text:'准备两版'});
  const respond=(member,id,text)=>{
    const granted=chat.claim('p',member,{messageId:id,requestId:randomUUID()});
    chat.reply('p',member,{messageId:id,claimToken:granted.claimToken,text,requestId:randomUUID()});
  };
  respond('deepseek',posted.id,JSON.stringify({reply:'先写故事',delegation:plan('antigravity')}));
  const root=desk.list()[0];
  assert.equal(root.state,'running');
  respond('antigravity',root.assignments[0].id,'故事');
  respond('deepseek',desk.list()[0].summaryId,JSON.stringify({reply:'再作核对',delegation:plan('codex')}));
  const next=()=>desk.list().find(b=>b.parent===root.id);
  assert.equal(next().assignments[0].scope,'text');
  respond('codex',next().assignments[0].id,'已核实');
  respond('deepseek',next().summaryId,'定稿');
  assert.equal(desk.list().find(b=>b.id===root.id).summary,'定稿');
});

test('两版桌面助手分别可发起文字接力，超出人物卡难度的自动邀请被挡住',t=>{
  const {store,ex,desk,done,tell}=setup(t);
  store.db.exec('CREATE TABLE task_execution_permissions(project_id TEXT,task_id TEXT,managed INTEGER,workspace_policy TEXT);'+
    'CREATE TABLE workbuddy_pairings(project_id TEXT,device_fingerprint TEXT);'+
    'CREATE TABLE workbuddy_intl_pairings(project_id TEXT,device_fingerprint TEXT)');
  const assistants=['workbuddy','workbuddy-intl'];
  const desks=new Map(assistants.map(member=>[member,new WorkBuddyDeliveries(store,ex,{member})]));
  store.workBuddyPaired=(p,m)=>p==='p' && assistants.includes(m);
  store.registerWorkBuddyDailyHandoff=(p,q,h,m)=>desks.get(m).registerDaily(p,q,h,'local');
  const respond=(client,text)=>{
    const {delivery}=client.lease('p','q','local');
    for(const state of ['sending','awaiting_reply']) client.act('p',{...delivery,state,requestId:randomUUID()},'local','transition');
    client.act('p',{...delivery,text,requestId:randomUUID()},'local','reply');
    return delivery.text;
  };
  for(const [member,client] of desks) {
    client.enqueue('p','q',{text:'帮我梳理',requestId:randomUUID(),expectedVersion:'v1',expectedRevision:store.getTask('p','q').revision,
      management:'free',delegationMode:'auto'});
    const sent=respond(client,JSON.stringify({reply:'请帮我核对',delegation:plan({member:'deepseek',scope:'text',instruction:'复核'})}));
    assert.match(sent,/人物卡.*自动投递/);
    const a=done('deepseek',null,'复核完毕');
    assert.equal(a.context.delegation.scope,'text');
    assert.match(respond(client,'完整回复'),/复核完毕/);
    assert.equal(desk.list().find(b=>b.lead===member).summary,'完整回复');
  }
  tell('deepseek',{management:'free'});
  done('deepseek',plan({member:'workbuddy',instruction:'难题推演',difficulty:'hard'}));
  assert.ok(desk.list().some(b=>b.state==='blocked' && b.note.includes('难度')));
});

test('普通对话连续点名两人，同一版本的文件仅发给两位，收齐后Codex只收到一次对比请求', t => {
  const {store,desk,ex,done}=setup(t);
  const root=mkdtempSync(join(tmpdir(),'of-same-file-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const permissions={directory:()=>root,projectOperations:new ProjectOperations()};
  const file=join(root,'摘要.md');
  writeFileSync(file,'第一份原文 · 不应直接出现在收件箱');
  store.db.exec('CREATE TABLE task_execution_permissions(project_id TEXT,task_id TEXT,managed INTEGER,workspace_policy TEXT);'+
    'CREATE TABLE workbuddy_pairings(project_id TEXT,device_fingerprint TEXT);'+
    'CREATE TABLE workbuddy_intl_pairings(project_id TEXT,device_fingerprint TEXT)');
  const desktop=new WorkBuddyDeliveries(store,ex,{member:'workbuddy'});
  store.workBuddyPaired=(p,m)=>p==='p' && m==='workbuddy';
  store.registerWorkBuddyDailyHandoff=(p,q,h)=>desktop.registerDaily(p,q,h,'local');
  const request={kind:'parallel_dispatch',requestId:randomUUID(),expectedVersion:'v1',expectedRevision:store.getTask('p','q').revision,
    text:'@WorkBuddy @Antigravity 各总结一次，交给 @Codex 对比',members:['workbuddy','antigravity'],reviewer:'codex',
    efforts:{codex:'ultra',antigravity:'medium'},directory:root,projectFiles:['摘要.md']};
  const send=()=>dispatchParallel(store,'p','q',request,permissions,containsSensitiveContent);
  const receipt=send();
  assert.equal(receipt.handoffIds.length,2);
  assert.equal(ex.queue('p','codex').length,0);
  assert.equal(desk.list()[0].reserved,1);
  assert.ok(!JSON.stringify(desk.list()).includes('第一份原文'));
  writeFileSync(file,'已改动');
  assert.equal(send().replayed,true);
  const {delivery}=desktop.lease('p','q','local');
  assert.match(delivery.text,/第一份原文/);
  const cat=done('antigravity',plan('deepseek'),'回执甲 / 春风');
  assert.equal(delivery.text,cat.context.body);
  assert.throws(()=>desk.guardAction(cat.input.handoffId,'project_read'),{code:'DELEGATION_SCOPE'});
  assert.equal(ex.queue('p','deepseek').length,0);
  assert.equal(ex.queue('p','codex').length,0);
  for(const state of ['sending','awaiting_reply']) desktop.act('p',{...delivery,state,requestId:randomUUID()},'local','transition');
  const reply={...delivery,text:'回执乙 / 细雨',requestId:randomUUID()};
  desktop.act('p',reply,'local','reply');
  desktop.act('p',reply,'local','reply');
  assert.equal(ex.queue('p','codex').length,1);
  const item=desk.list()[0];
  assert.equal(item.compareBy,'codex');
  assert.equal(item.selected.codex.effort,'ultra');
  assert.equal(item.summaryStatus,'queued');
  assert.equal(ex.getHandoff('p',item.summaryId).effort_override,'ultra');
  const silver=done('codex',plan('deepseek'),'对比完成');
  assert.match(silver.context.body,/回执乙.*回执甲/s);
  assert.doesNotMatch(silver.context.body,/第一份原文/);
  assert.equal(desk.list()[0].state,'completed');
  assert.equal(desk.list()[0].summary,'对比完成');
  assert.equal(ex.queue('p','deepseek').length,0);
});

test('点名后分别回交、回收、缺席回滚和过期重试互不干扰',t=>{
  const {store,ex,desk,done,decide}=setup(t);
  const send=fields=>dispatchParallel(store,'p','q',{kind:'parallel_dispatch',requestId:randomUUID(),
    expectedVersion:'v1',expectedRevision:store.getTask('p','q').revision,text:'分别列出一个关键词',
    members:['antigravity','deepseek'],...fields});
  assert.throws(()=>send({reviewer:'deepseek'}),{code:'INVALID_PARALLEL_REQUEST'});
  const old=desk.available;
  desk.available=(p,t,m)=>m!=='deepseek';
  assert.throws(()=>send({}),{code:'PROJECT_RUNTIME_UNAVAILABLE'});
  assert.equal(ex.queue('p','antigravity').length,0);
  desk.available=old;
  send({});
  assert.equal(desk.list()[0].reserved,0);
  done('antigravity',null,'甲');
  done('deepseek',null,'乙');
  assert.equal(desk.list()[0].state,'completed');
  assert.equal(desk.list()[0].used,2);
  assert.equal(ex.queue('p','antigravity').length,0);
  const second=send({reviewer:'codex'});
  decide({id:second.batchId},'revoke');
  assert.equal(ex.queue('p','deepseek').length,0);
  assert.equal(ex.queue('p','codex').length,0);
});

test('Codex在公开普通对话发起分工，先派后报，收齐才回交，重放不多发',t=>{
  const {desk,ex,tell,done}=setup(t);
  tell();
  const first=done('codex',plan('antigravity','deepseek'));
  assert.equal(first.context.delegation.requiresApproval,false);
  const b=desk.list()[0];
  assert.equal(b.state,'running');
  assert.equal(b.unread,true);
  assert.equal(b.assignments.length,2);
  assert.ok(b.assignments.every(x=>x.grant.consumed));
  const a=done('antigravity',null,'春');
  ex.finish('p','antigravity',a.input);
  assert.equal(ex.queue('p','codex').length,0);
  done('deepseek',null,'风');
  assert.equal(ex.queue('p','codex').length,1);
  const sum=done('codex',plan('deepseek'),'春风');
  assert.match(sum.context.body,/春.*风/s);
  assert.equal(sum.context.delegation.role,'summary');
  assert.equal(desk.list().length,1);
  assert.equal(desk.list()[0].summary,'春风');
  assert.equal(desk.list()[0].state,'completed');
  assert.equal(ex.queue('p','deepseek').length,0);
});

test('Antigravity提申请，Codex只读审批摘要，再交DeepSeek，结果先回Antigravity，再由Codex收口',t=>{
  const {desk,ex,tell,done}=setup(t);
  tell();done('codex',plan('antigravity'));
  const a=done('antigravity',plan('deepseek'),'这里是未给审核人看的过程稿');
  assert.equal(a.context.delegation.review,'lead');
  assert.equal(ex.queue('p','deepseek').length,0);
  const card=done('codex',null,'缩小范围','complete',{action:'adjust',note:'只需计数',scope:'text',instruction:'仅答算式的结果'});
  assert.equal(card.context.delegation.role,'review');
  assert.doesNotMatch(JSON.stringify(card.context),/未给审核人看的过程稿/);
  assert.equal(card.context.goal,'');
  const fish=done('deepseek',null,'九');
  assert.match(fish.context.body,/仅答算式的结果/);
  assert.equal(fish.context.delegation.scope,'text');
  assert.throws(()=>desk.guardAction(fish.input.handoffId,'project_read'),{code:'DELEGATION_SCOPE'});
  assert.equal(ex.queue('p','codex').length,0);
  const cat=done('antigravity',null,'九枚硬币');
  assert.match(cat.context.body,/未给审核人看的过程稿.*九/s);
  assert.equal(cat.context.delegation.role,'return');
  const end=done('codex',null,'已合并');
  assert.match(end.context.body,/九枚硬币/);
  const finalInput=JSON.parse(end.context.body.split('\n').slice(1).join('\n'));
  assert.equal(finalInput.results[0].subReceipts[0].reply,'九');
  assert.equal(finalInput.results[0].subReceipts[0].from,'DeepSeek');
  assert.equal(finalInput.results[0].subReceipts[0].to,'Antigravity');
  assert.ok(Date.parse(finalInput.results[0].subReceipts[0].at)<=Date.parse(finalInput.results[0].at));
  assert.doesNotMatch(end.context.body,/未给审核人看的过程稿/);
  const list=desk.list();
  const child=list.find(x=>x.parent);
  assert.equal(child.approvedBy,'codex');
  assert.equal(child.assignments[0].grant.approver,'codex');
  assert.equal(child.originalPlan[0].scope,'read');
  assert.equal(child.assignments[0].scope,'text');
  assert.ok(list.every(x=>x.state==='completed' && x.used===5 && x.reserved===0));
});

for(const member of ['deepseek','gemini','codex','antigravity']) test(member+' 需要的人工审批不会被冒名、重复确认或错误项目绕过',t=>{
  const {desk,ex,tell,done,decide}=setup(t);
  const target=member==='codex'?'antigravity':'codex';
  tell(member,['codex','antigravity'].includes(member)?{delegationMode:'ask'}:{});
  const leader=done(member,plan(target));
  assert.equal(leader.context.delegation.requiresApproval,true);
  const b=desk.list()[0];
  assert.equal(b.state,'pending');
  assert.equal(ex.queue('p',target).length,0);
  assert.throws(()=>desk.decide('other',b.id,{requestId:randomUUID(),action:'approve'}));
  assert.throws(()=>decide(b,'approve',{lead:'codex'}));
  const requestId=randomUUID();
  const first=decide(b,'approve',{requestId});
  assert.deepEqual(decide(b,'approve',{requestId}),{...first,created:false,replayed:true});
  assert.throws(()=>decide(b,'approve'),{code:'DELEGATION_INVALID'});
  assert.equal(ex.queue('p',target).length,1);
  assert.equal(desk.list()[0].approvedBy,'user');
});

test('自主管理限名单、轮次与范围，下级为DeepSeek时仍须用户确认',t=>{
  const {desk,ex,tell,done,decide}=setup(t);
  assert.throws(()=>tell('codex',{management:'autonomous'}));
  tell('codex',{management:'autonomous',delegationMembers:['antigravity','deepseek','gemini'],delegationBudget:6,delegationScope:'read'});
  done('codex',plan('antigravity'));done('antigravity',plan('deepseek'));done('deepseek',plan('gemini'));
  const list=desk.list();
  assert.equal(list.find(x=>x.depth===1).reviewer,'budget');
  const last=list.find(x=>x.depth===2);
  assert.equal(last.state,'pending');
  assert.equal(last.reviewer,'user');
  assert.equal(ex.queue('p','gemini').length,0);
  decide(last,'reject');
  assert.match(done('antigravity',null,'整理').context.body,/协作未继续/);
  done('codex');
  assert.equal(desk.list().find(x=>!x.parent).state,'completed');
});

test('子任务越权、祖先循环、名单外目标和预算不足时不发出任何超额工作',t=>{
  const {desk,ex,tell,done}=setup(t);
  tell('codex',{delegationScope:'read'});
  done('codex',plan('antigravity'));
  done('antigravity',plan({member:'deepseek',scope:'work',instruction:'不是只读'}));
  assert.equal(ex.queue('p','deepseek').length,0);
  assert.equal(desk.list().find(x=>x.parent).state,'rejected');
  done('codex');
  for (const options of [{delegationMembers:['antigravity']},{delegationBudget:2}]) {
    tell('codex',options);done('codex',plan('antigravity','deepseek'));
    assert.equal(ex.queue('p','deepseek').length+ex.queue('p','antigravity').length,0);
  }
  tell('codex');done('codex',plan('antigravity'));done('antigravity',plan('codex'));
  assert.equal(ex.queue('p','codex').length,1);
  assert.equal(done('codex').context.delegation.role,'summary');
});

test('集中管理、独立完成和私信都不能被回执里的字段扩大权限',t=>{
  const {ex,tell,done,desk}=setup(t);
  for(const options of [{visibility:'private'},{delegationMode:'solo'}]) {
    tell('codex',options);
    assert.equal(done('codex',plan('deepseek')).context.delegation,undefined);
  }
  assert.equal(desk.list().length,0);
  tell('codex',{management:'central'});
  done('codex',plan('antigravity'));done('antigravity',plan('deepseek'));
  assert.equal(ex.queue('p','deepseek').length,0);
  assert.equal(desk.list().length,1);
  assert.equal(done('codex').context.delegation.role,'summary');
});

test('一次权限绑定内容、目标和工作范围，跨版本或撤回后不能使用',t=>{
  const {ex,desk,tell,done,store,decide}=setup(t);
  tell('deepseek');done('deepseek',plan('codex'));
  const req=desk.list()[0];
  store.db.exec("UPDATE tasks SET input_version='v2' WHERE task_id='q'");
  assert.throws(()=>decide(req,'approve'));
  assert.equal(desk.list()[0].state,'expired');
  tell('codex');done('codex',plan('antigravity'));
  const b=desk.list().find(x=>x.state==='running');
  const a=b.assignments[0];
  const grant=store.db.prepare('SELECT * FROM delegate_grants WHERE batch=?').get(b.id);
  assert.throws(()=>desk.spend(desk.batch(b.id),0,{...a,instruction:'改成别的任务'},'codex',grant.id));
  assert.throws(()=>desk.spend(desk.batch(b.id),0,a,'codex',grant.id));
  const c=ex.claimNext('p','antigravity',{requestId:randomUUID()});
  decide(b,'revoke');
  assert.equal(ex.queue('p','codex').length,0);
  assert.throws(()=>desk.guardAction(c.handoffId,'project_read'),{code:'DELEGATION_REVOKED'});
  const result=ex.finish('p','antigravity',{...c,requestId:randomUUID(),result:{body:'迟到'},summary:'已完成'});
  assert.equal(result.accepted,false);
  assert.equal(desk.list().find(r=>r.id===b.id).state,'revoked');
  assert.equal(ex.queue('p','codex').length,0);
});

test('MCP 申请绑定当次领取，申请本身不投递，验收后才生效',t=>{
  const {desk,ex,store,tell}=setup(t);
  tell('codex',{delegationScope:'read'});
  const job=ex.reserveDispatch({members:['codex']});
  const c=ex.claimNext('p','codex',{...job,requestId:randomUUID()});
  const identity={member:'codex',run:{...job}};
  const rpc=(method,params)=>mcpResponse({jsonrpc:'2.0',id:1,method,params},identity,store,ex).result;
  const names=rpc('tools/list',{}).tools.map(x=>x.name);
  assert.ok(names.includes('request_collaboration'));
  assert.ok(!names.includes('send_handoff'));
  const request={...Object.fromEntries(['projectId','handoffId','claimId','inputVersion'].map(k=>[k,c[k]])),requestId:randomUUID(),plan:plan('antigravity')};
  assert.equal(rpc('tools/call',{name:'request_collaboration',arguments:{...request,handoffId:'wrong'}}).isError,true);
  const result=rpc('tools/call',{name:'request_collaboration',arguments:request}).structuredContent;
  assert.equal(result?.queued,false);
  assert.equal(desk.list().length,0);
  ex.finish('p','codex',{...c,requestId:randomUUID(),summary:'已申请',result:{body:'已申请'}});
  assert.equal(ex.queue('p','antigravity').length,1);
  assert.equal(desk.list()[0].assignments[0].scope,'read');
});

test('日常文字协作有自己的审批和回收，生成消息清楚标明发起人',t=>{
  const {chat,desk}=setup(t);
  const sent=chat.post('p',{recipient:'codex',requestId:randomUUID(),text:'请Antigravity协助'});
  function respond(member,id,text) {
    const granted=chat.claim('p',member,{messageId:id,requestId:randomUUID()});
    return chat.reply('p',member,{messageId:id,claimToken:granted.claimToken,text,requestId:randomUUID()});
  }
  const request={reply:'正在准备',delegation:plan('antigravity')};
  respond('codex',sent.id,JSON.stringify(request));
  const item=desk.list()[0];
  assert.equal(item.taskId,null);
  const child=item.assignments[0];
  assert.equal(child.scope,'text');
  const {messages}=chat.list('p');
  assert.equal(messages.at(-1).delegatedBy,'codex');
  assert.equal(messages[0].reply.text,'正在准备');
  assert.throws(()=>chat.reopen('p',{requestId:randomUUID(),messageId:child.id,claimVersion:0,recipient:'deepseek'}));
  respond('antigravity',child.id,'一句答复');
  const summary=desk.list()[0].summaryId;
  assert.match(chat.row('p',summary).body,/一句答复/);
  respond('codex',summary,'已经收齐');
  assert.equal(desk.list()[0].summary,'已经收齐');
});

test('同一事项两路云端必须显式选择，账号固定，脱离原共享会话，各交一份回执',t=>{
  const {ex,tell,done,desk}=setup(t);
  const work=plan({member:'gemini',slot:'edge',instruction:'青'},{member:'gemini',slot:'chrome',instruction:'红'});
  tell();done('codex',work);
  assert.equal(ex.queue('p','gemini').length,0);
  tell('codex',{dualCloud:true});done('codex',work);
  const x=ex.reserveDispatch({members:['gemini']});
  ex.markStarted(x.runId,{provider:'gemini',cloudSlot:'chrome'});
  const y=ex.reserveDispatch({members:['gemini']});
  assert.notEqual(x.sessionScope,y.sessionScope);
  assert.equal(x.cloudSlot,'edge');
  assert.equal(y.cloudSlot,'chrome');
  for(const job of [y,x]) {
    const c=ex.claimNext('p','gemini',{...job,requestId:randomUUID()});
    assert.ok(c);
    ex.finish('p','gemini',{...c,requestId:randomUUID(),summary:'完成',result:{body:'结果 '+job.cloudSlot}});
  }
  assert.deepEqual(desk.list().find(i=>i.state==='summarizing').assignments.map(i=>i.answer),['结果 edge','结果 chrome']);
  assert.match(done('codex').context.body,/Edge.*结果 edge.*Chrome.*结果 chrome/);
});
test('重启之后待批单仍在，之前的确认和汇总均不会重复投递',t=>{
  const root=mkdtempSync(join(tmpdir(),'our-future-review-'));
  const path=join(root,'hub.sqlite');
  const db=new HubStore(path);
  const exe=new HubExecution(db);
  db.registerProject({projectId:'p',title:'demo'});db.createTask({projectId:'p',taskId:'q',title:'你好'});
  db.send('p','q','user',{requestId:randomUUID(),recipient:'deepseek',body:'求助',summary:'求助',kind:'assignment'});
  const c=exe.claimNext('p','deepseek',{requestId:randomUUID()});
  exe.finish('p','deepseek',{...c,requestId:randomUUID(),summary:'建议',result:{body:'申请',delegation:plan('codex')}});
  db.close();
  const resumed=new HubStore(path);const ex=new HubExecution(resumed);
  try {
    const b=resumed.delegation.list()[0];
    assert.equal(b.state,'pending');
    assert.equal(ex.queue('p','codex').length,0);
    resumed.delegation.decide('p',b.id,{requestId:randomUUID(),action:'approve'});
    assert.equal(ex.queue('p','codex').length,1);
  } finally {resumed.close();rmSync(root,{recursive:true,force:true});}
});

test('桌面桥按原交办唤起，拒绝跨版本或已经发出的请求，并区分未写完与已发出',async t=>{
  const {store,ex,desk,tell,done}=setup(t);
  store.db.exec(`CREATE TABLE IF NOT EXISTS task_execution_permissions(project_id TEXT,task_id TEXT,managed INTEGER,workspace_policy TEXT);
    CREATE TABLE workbuddy_pairings(project_id TEXT,device_fingerprint TEXT);
    CREATE TABLE workbuddy_intl_pairings(project_id TEXT,device_fingerprint TEXT)`);
  const members=['workbuddy','workbuddy-intl'];
  const desktops=Object.fromEntries(members.map(member=>[member,new WorkBuddyDeliveries(store,ex,{member})]));
  store.workBuddyPaired=(p,m)=>p==='p'&&members.includes(m);
  store.registerWorkBuddyDailyHandoff=(p,q,h,m)=>desktops[m].registerDaily(p,q,h,'dev-'+m);
  const calls=[];
  const bridge={view:(p,m)=>({state:'paired',available:true,deviceFingerprint:'dev-'+m})};
  const local=startLocalWorkBuddy({store,bridge,interval:60000,executable:process.execPath,invoke:async(_file,args)=>{
    calls.push(args);return {member:args.includes('intl')?'workbuddy-intl':'workbuddy',shown:true};
  }});
  try {
    members.forEach(m=>store.db.prepare('INSERT INTO workbuddy_local_projects VALUES(?,?,?)').run(m,'p','dev-'+m));
    tell('codex',{delegationScope:'text'});
    done('codex',plan(...members));
    const read=m=>desk.list()[0].assignments.find(s=>s.member===m);
    for(const member of members) {
      const desktop=desktops[member],dev='dev-'+member;
      const {delivery:q}=desktop.lease('p','q',dev);
      const act=(state,reviewReason)=>desktop.act('p',{...q,state,reviewReason,requestId:randomUUID()},dev,'transition');
      assert.ok(q.text.length<600);
      assert.equal(read(member).desktopState,'leased');
      await assert.rejects(local.showWaitingWindow('p',member==='workbuddy'?members[1]:members[0],q.handoffId),{code:'DESKTOP_MOVED'});
      await local.showWaitingWindow('p',member,q.handoffId);
      act('sending');
      await assert.rejects(local.showWaitingWindow('p',member,q.handoffId),{code:'DESKTOP_MOVED'});
      if(member==='workbuddy') {
        assert.throws(()=>act('needs_review','reply_read_failed'),{code:'BRIDGE_STATE_CONFLICT'});
        act('needs_review','draft_incomplete');
        assert.match(read(member).desktopNote,/尚未点击/);
      } else {
        act('awaiting_reply');
        assert.throws(()=>act('needs_review','draft_incomplete'),{code:'BRIDGE_STATE_CONFLICT'});
        act('needs_review','reply_read_failed');
        assert.match(read(member).desktopNote,/已发出/);
      }
      assert.equal(desk.list()[0].state,'attention');
    }
    assert.deepEqual(calls,[['show-window'],['show-window','--edition','intl']]);
  }finally {await local.close();}
});

for(const member of ['workbuddy','workbuddy-intl']) test(member+' 原回执取回必须先预览、再确认，跨任务或更换答复后不能写入',async t=>{
  const {store,ex,desk,tell,done}=setup(t);
  store.db.exec(`CREATE TABLE IF NOT EXISTS task_execution_permissions(project_id TEXT,task_id TEXT,managed INTEGER,workspace_policy TEXT);
    CREATE TABLE workbuddy_pairings(project_id TEXT,device_fingerprint TEXT);
    CREATE TABLE workbuddy_intl_pairings(project_id TEXT,device_fingerprint TEXT)`);
  const api=new WorkBuddyDeliveries(store,ex,{member});
  const device='fixture-'+member;
  store.workBuddyPaired=(p,m)=>p==='p' && m===member;
  store.registerWorkBuddyDailyHandoff=(p,q,h)=>api.registerDaily(p,q,h,device);
  tell('codex',{delegationScope:'text'});
  done('codex',plan(member));
  const {delivery}=api.lease('p','q',device);
  const {projectId,taskId,handoffId,inputVersion,runId,claimId}=delivery;
  const ids={projectId,taskId,handoffId,inputVersion,runId,claimId};
  const mark=randomUUID().replaceAll('-','').slice(0,24).toUpperCase();
  const move=(state,extra={})=>api.act('p',{...ids,requestId:state+'-'+claimId,state,...extra},device,'transition');
  move('sending');
  if(member==='workbuddy')move('awaiting_reply',{turnToken:mark});
  move('needs_review',member==='workbuddy'?{reviewReason:'reply_read_failed'}:{});
  const bridge={view:()=>({state:'paired',deviceFingerprint:device}),forMember:()=>api};
  let answer='星夜共读',recoveries=0;
  const run=async(m,cmd,args)=>{
    assert.equal(m,member);
    if(cmd==='preview-reply'){
      assert.equal(JSON.parse(args[2]),delivery.text);
      return {member,turnToken:mark,answer};
    }
    assert.equal(cmd,'recover-reviewed');
    assert.equal(args[3],mark);
    assert.equal(args[2],handoffId);
    recoveries++;
    api.act('p',{...ids,text:answer,turnToken:mark,requestId:randomUUID()},device,'recover-reply');
    return 0;
  };
  const readback=createReadback({view:()=>({managedHere:true}),run,bridge});
  const preview=()=>readback('p','q',member,handoffId,{action:'preview'});
  const confirm=(proof,task='q')=>readback('p',task,member,handoffId,{action:'confirm',proof});
  const one=await preview();
  assert.equal(one.answer,'星夜共读');
  assert.ok(!one.turnToken && !one.claimId && !one.runId);
  assert.equal(ex.queue('p','codex').length,0);
  await assert.rejects(confirm(one.proof,'wrong'),{code:'DESKTOP_READBACK'});
  answer='另一轮';
  await assert.rejects(confirm(one.proof),{code:'DESKTOP_READBACK'});
  answer='星夜共读';
  await assert.rejects(confirm(one.proof),{code:'DESKTOP_READBACK'});
  assert.equal(recoveries,0);
  const fresh=await preview();
  assert.deepEqual(await confirm(fresh.proof),{recovered:true});
  await assert.rejects(confirm(fresh.proof),{code:'DESKTOP_READBACK'});
  assert.equal(recoveries,1);
  const returned=desk.list()[0].assignments[0];
  assert.equal(returned.answer,answer);
  assert.equal(returned.recovered,true);
  assert.equal(ex.queue('p','codex').length,1);
  assert.match(done('codex',null,answer).context.body,/星夜共读/);
  assert.equal(desk.list()[0].state,'completed');
});
