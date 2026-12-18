import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {HubStore} from './store.mjs';
import {HubExecution} from './execution.mjs';
import {createGeminiDriver} from './runtime/gemini-web-driver.mjs';
import {parallelPlan} from './parallel-dispatch.mjs';

function lab(t, fake) {
  const folder=mkdtempSync(join(tmpdir(),'console-hold-'));
  const store=new HubStore(':memory:');
  const ex=new HubExecution(store),db=store.db;
  const calls=[];
  const permissions={claim:(project,member,body)=>{
    const item=ex.getHandoff(project,body.handoffId);
    ex.validClaim(item,member,body);
    return {item};
  }};
  const start=()=>createGeminiDriver({store,execution:ex,permissions,filename:':memory:',runRoot:folder,downloadDir:folder,
    browser:async()=>{calls.push('attach');if(!fake) throw Error('禁止连接真实网页');return fake(calls);}});
  const driver=start();
  store.delegation.activeSlot=()=>driver.slot().activeSlot;
  t.after(async()=>{await driver.close();store.close();rmSync(folder,{recursive:true,force:true});});
  store.registerProject({projectId:'p',title:'离线核对'});
  const task=()=>store.getTask('p','q');
  store.createTask({projectId:'p',taskId:'q',title:'审稿',currentOwner:'gemini'});
  const base={kind:'quick_dispatch',requestId:randomUUID(),text:'审阅一段文字。',recipient:'gemini',
     expectedRevision:task().revision,expectedVersion:'v1',expectedGeminiSlot:'edge'};
  const {handoffId:h}=store.send('p','q','user',base);
  const run=ex.reserveDispatch({members:['gemini']});
  assert.equal(run.handoffId,h);
  ex.markStarted(run.runId,{provider:'gemini-hub-session',cloudSlot:'edge'});
  const {claimId}=ex.claimNext('p','gemini',{...run,requestId:randomUUID()});
  const id=randomUUID(),lock=join(folder,'.hub-active-edge');
  const legacy=(state='uncertain',text=null)=>{
    db.prepare("INSERT INTO gemini_web_tasks (id,project,task,handoff,claim,run,request,digest,slot,submitted,state,counted,response,peer) VALUES (?,'p','q',?,?,?,?,'digest','edge',?,?,1,?,1)")
      .run(id,h,claimId,run.runId,randomUUID(),new Date().toISOString(),state,text ? JSON.stringify({text}) : null);
    ex.publishActivity(ex.getHandoff('p',h),'working','gemini_submitted','正在使用账号一','test');
    if(state==='uncertain'||state==='running') writeFileSync(lock,id);
    ex.markDispatchFailed(run.runId,'The operation was aborted due to timeout',{uncertain:true});
  };
  const stop={confirmedStopped:true,slot:'edge',runId:run.runId};
  return {store,driver,db,ex,run,claimId,h,legacy,calls,task,start,stop,base,id,lock};
}

test('restart preserves a legacy hold, distinguishes last submit and stop-wait time and does not touch the browser',async t=>{
  const {store,ex,driver,legacy,calls,task,start,lock,h,base}=lab(t);
  legacy();
  const original=task();
  const issue=original.dispatch;
  assert.equal(issue.detail,'gemini_reply_timeout');
  assert.equal(issue.state,'needs_check');
  assert.equal(issue.cloud.state,'uncertain');
  assert.ok(issue.cloud.lastProgressAt && issue.cloud.submittedAt && issue.waitingSince);
  for(const flag of ['linked','answerSaved','receiptSaved','webStopped']) assert.equal(issue.cloud[flag],false);
  assert.equal(ex.runsFor('p','q')[0].cloud.slot,'edge');
  assert.equal(store.cloudPreview('p','q',h),undefined);
  await driver.recover();
  const reboot=start();
  await reboot.recover();
  assert.deepEqual(task(),original);
  assert.ok(existsSync(lock));
  assert.equal(task().cloudRoute.pendingCheck,true);
  assert.equal(reboot.slot().pendingChecks.edge,true);
  assert.equal(store.send('p','q','user',base).handoffId,h);
  assert.throws(()=>ex.control('p','q','user',{requestId:randomUUID(),action:'recover',handoffId:h,
    expectedVersion:'v1',expectedRevision:task().revision,discardRunningClaim:true}),{code:'WEB_STOP_NOT_CONFIRMED'});
  assert.ok(!ex.reserveDispatch({members:['gemini']}));
  assert.equal(ex.runsFor('p','q').length,1);
  assert.deepEqual(calls,[]);
});

test('only exact human confirmation releases the held account, never requeues or clicks Stop',async t=>{
  const {store,driver,ex,legacy,calls,stop,task,h,lock}=lab(t);
  legacy('running');
  await driver.recover();
  assert.equal(task().cloudRoute.pendingCheck,true);
  for(const override of [{confirmedStopped:false},{slot:'chrome'},{runId:randomUUID()},{stop:true}])
    assert.throws(()=>driver.confirmStopped('p','q',h,{...stop,...override}));
  assert.ok(existsSync(lock));
  assert.equal(driver.confirmStopped('p','q',h,stop).released,true);
  assert.equal(task().cloudRoute.pendingCheck,false);
  assert.equal(task().dispatch.cloud.state,'confirmed_stopped');
  assert.equal(task().dispatch.state,'needs_check');
  assert.equal(store.db.prepare('SELECT status FROM handoffs WHERE handoff_id=?').get(h).status,'reconciling');
  assert.equal(ex.runsFor('p','q').length,1);
  assert.ok(!existsSync(lock));
  assert.deepEqual(calls,[]);
});

test('no fallback to a different account, held accounts are also absent from delegation candidates',async t=>{
  const {store,driver,legacy,base,calls}=lab(t);
  legacy();
  store.createTask({projectId:'p',taskId:'another',title:'新事项'});
  const input={...base,requestId:randomUUID(),expectedRevision:store.getTask('p','another').revision};
  const dispatch=()=>store.send('p','another','user',input);
  assert.throws(dispatch,{code:'CLOUD_SLOT_HELD'});
  const group={...input,kind:'parallel_dispatch',members:['codex','gemini']};
  delete group.recipient;
  assert.throws(()=>parallelPlan(store,'p','another',group),{code:'CLOUD_SLOT_HELD'});
  const origin=store.send('p','another','user',{...input,requestId:randomUUID(),recipient:'codex',management:'free',dualCloud:true});
  const context=store.delegation.context(origin.handoffId,'p','another','codex');
  assert.deepEqual(context.candidates.filter(c=>c.member==='gemini').map(c=>c.slot),['chrome']);
  await driver.switchSlot('chrome');
  assert.equal(store.getTask('p','q').dispatch.cloud.slot,'edge');
  input.expectedRevision=store.getTask('p','another').revision;
  assert.throws(dispatch,{code:'CLOUD_SLOT_CHANGED'});
  input.expectedGeminiSlot='chrome';
  assert.equal(store.delegation.origin(dispatch().handoffId).cloud,'chrome');
  assert.deepEqual(calls,[]);
});

test('a readable archived answer can be previewed without accepting it, revealing a tool or fetching anything',t=>{
  const {store,task,legacy,calls,h,db}=lab(t);
  legacy('fetched',JSON.stringify({body:'留存文字',summary:'仅供核对',outcome:'complete'}));
  assert.equal(task().dispatch.cloud.answerSaved,true);
  assert.equal(task().dispatch.cloud.receiptSaved,false);
  assert.equal(store.cloudPreview('p','q',h).body,'留存文字');
  assert.equal(store.cloudPreview('p','elsewhere',h),undefined);
  db.prepare('UPDATE gemini_web_tasks SET response=?').run(JSON.stringify({text:'{"tool":"read_project_file","body":"遮蔽"}'}));
  assert.equal(store.cloudPreview('p','q',h),undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM handoff_receipts').get().n,0);
  assert.deepEqual(calls,[]);
});

test('a completed-looking body without the site completion flag stays a local preview, not a receipt',async t=>{
  const stub=lab(t,calls=>{
    let reads=0;
    return {targetId:'local',submit:async(p,s,start)=>{start();calls.push('submit');},
      read:async()=>{
        if(reads++) throw Error('tab detached');
        return {status:'running',hasText:true,conversation:'/app/aa112233445566ee',candidate:'{"body":"待核对稿"}'};
      },
      disconnect:()=>calls.push('disconnect'),cancel:async()=>{calls.push('cancel');return false;},close:async()=>calls.push('close')};
  });
  const {run,driver,store,ex,task,claimId,calls,h,db}=stub;
  await assert.rejects(driver.peerTurn(run,claimId,'一句话','edge',new AbortController().signal),{code:'GEMINI_WEB_UNCONFIRMED'});
  ex.markDispatchFailed(run.runId,'gemini_web_unconfirmed',{uncertain:true});
  assert.equal(task().dispatch.cloud.draftSaved,true);
  assert.equal(task().dispatch.cloud.receiptSaved,false);
  assert.equal(task().dispatch.cloud.answerSaved,false);
  assert.equal(store.cloudPreview('p','q',h)?.body,'待核对稿');
  assert.equal(db.prepare('SELECT count(*) n FROM handoff_receipts').get().n,0);
  assert.equal(db.prepare('SELECT response FROM gemini_web_tasks').get().response,null);
  assert.ok(!JSON.stringify(task()).includes('待核对稿'));
  assert.deepEqual(calls,['attach','submit','disconnect']);
});

test('lost browser connection preserves submission model and effort, with no cancel, duplicate send or inferred receipt',async t=>{
  const labData=lab(t,calls=>({
    targetId:'local-stub',
    submit:async(prompt,signal,beforeSend)=>{beforeSend();calls.push('submit');return {current:'Neon',effort:'high'};},
    read:async()=>{throw Error('simulated lost connection');},
    disconnect:()=>calls.push('disconnect'),cancel:async()=>{calls.push('cancel');return true;},close:async()=>calls.push('close')
  }));
  const {run,driver,ex,task,claimId,calls}=labData;
  await assert.rejects(driver.peerTurn(run,claimId,'一句话','edge',new AbortController().signal),{code:'GEMINI_WEB_UNCONFIRMED'});
  ex.markDispatchFailed(run.runId,'gemini_web_unconfirmed',{uncertain:true});
  const data=task().dispatch.cloud;
  assert.equal(data.pageModel,'Neon');
  assert.equal(data.pageEffort,'high');
  assert.equal(data.phase,'sent');
  assert.ok(data.lastProgressAt);
  assert.equal(data.state,'uncertain');
  assert.equal(data.receiptSaved,false);
  assert.equal(task().cloudRoute.last.effectiveModel,null);
  assert.deepEqual(calls,['attach','submit','disconnect']);
});
