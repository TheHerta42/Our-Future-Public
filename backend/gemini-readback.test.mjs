import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HubStore } from './store.mjs';
import { HubExecution } from './execution.mjs';
import { ProjectConnections } from './workbench.mjs';
import { createGeminiDriver } from './runtime/gemini-web-driver.mjs';
import { createGeminiReadback } from './gemini-readback.mjs';

// Keep real claims, retries, receipt history and the lead's continuation. Only
// the website and its local archive are fixtures. No browser or provider runs.
function fixture(t, scope='read') {
  const root=mkdtempSync(join(tmpdir(),'hub-receipt-'));
  const store=new HubStore(':memory:'), db=store.db, ex=new HubExecution(store);
  t.after(()=>{ store.close(); rmSync(root,{recursive:true,force:true}); });
  new ProjectConnections(store);
  createGeminiDriver({store, execution:ex, filename:':memory:', runRoot:root, downloadDir:root,
    browser:async()=>assert.fail('Readback must not contact the website')});
  store.registerProject({projectId:'p',title:'样例'});
  store.createTask({projectId:'p',taskId:'q',title:'分工'});
  db.prepare('INSERT INTO project_connections VALUES (?,?,0)').run('p',root);
  store.send('p','q','user',{requestId:randomUUID(),kind:'assignment',recipient:'codex',summary:'需求',
    body:'请Gemini检查标注，再整理建议',visibility:'public',management:'free'});
  const lead=ex.claimNext('p','codex',{requestId:randomUUID()});
  ex.finish('p','codex',{...lead,requestId:randomUUID(),outcome:'complete',summary:'请核对',
    result:{body:'请核对',delegation:{reason:'分工',assignments:[{member:'gemini',slot:'edge',scope,instruction:'检查标注'}]}}});
  const claim=()=>{
    const job=ex.reserveDispatch({members:['gemini']});
    assert.ok(job);
    ex.markStarted(job.runId,{provider:'gemini-hub-session',cloudSlot:'edge'});
    const c=ex.claimNext('p','gemini',{...job,requestId:randomUUID()});
    assert.ok(c?.claimId);
    return {...c,runId:job.runId};
  };
  let current=claim(), active=false;
  const h=current.handoffId;
  const api=createGeminiReadback({store,execution:ex,runRoot:root,active:id=>active && id===current.runId});
  store.hasGeminiReceipt=api.available;
  const save=(text,slot='edge')=>{
    const id=randomUUID(), dir=join(root,current.runId,'gemini-artifacts',id);
    mkdirSync(dir,{recursive:true});
    const file=join(dir,'result.md');
    writeFileSync(file,text);
    db.prepare("INSERT INTO gemini_web_tasks (id,project,task,handoff,claim,run,request,digest,slot,submitted,state,counted,response,files,peer) VALUES (?,'p','q',?,?,?,?,'test',?,?,'fetched',1,?,'[]',1)")
      .run(id,h,current.claimId,current.runId,randomUUID(),slot,new Date().toISOString(),JSON.stringify({text,files:[]}));
    ex.publishActivity(ex.getHandoff('p',h),'working','gemini_reply_read','已读取网页回复',id);
    return {file,id,run:current.runId};
  };
  const stop=()=>ex.markDispatchEnded(current.runId,{state:'blocked',reason:'网页回复无法读取'});
  const retry=()=>{
    ex.control('p','q','user',{requestId:randomUUID(),action:'recover',handoffId:h,discardRunningClaim:true});
    current=claim();
  };
  return {db,h,store,ex,save,stop,retry,active:value=>{active=value;},
    available:()=>api.available('p','q',h), read:body=>api.readback('p','q',h,body)};
}

const first=JSON.stringify({summary:'早一轮',body:'初稿',outcome:'complete'});
const complete='{"summary":"校对完毕","body":"第一行\n第二行","outcome":"complete"}';
const confirm=({expires,proof})=>({action:'confirm',requestId:randomUUID(),expires,proof});

test('只读重试可取回同一交办的最近一份完整回复，原领取保持失效，负责人仅接手一次',t=>{
  const f=fixture(t);
  f.save(first);
  const last=f.save(complete);
  f.stop(); f.retry();
  f.save('{"tool":"read_project_file","arguments":{"path":"demo.md"}}');
  f.stop();
  assert.equal(f.store.getTask('p','q').dispatch.detail,'gemini_saved_reply');
  const view=f.read({action:'preview'});
  assert.equal(view.body,'第一行\n第二行');
  assert.ok(view.layoutRepaired && view.earlierAttempt);
  const input=confirm(view);
  const result=f.read(input);
  assert.ok(result.recovered);
  assert.deepEqual(f.read(input),{...result,created:false,replayed:true});
  assert.throws(()=>f.read(confirm(view)));
  assert.equal(f.available(),false);
  const q=sql=>f.db.prepare(sql).get(f.h);
  const receipt=JSON.parse(q('SELECT body FROM handoff_receipts WHERE handoff_id=?').body);
  assert.equal(receipt.result.operatorRecovery.geminiTaskId,last.id);
  assert.equal(receipt.result.operatorRecovery.sourceRunId,last.run);
  assert.equal(q('SELECT COUNT(*) AS n FROM execution_receipt_history WHERE handoff_id=? AND accepted=1').n,1);
  assert.equal(q('SELECT COUNT(*) AS n FROM gemini_web_tasks WHERE handoff=?').n,3);
  assert.equal(f.db.prepare('SELECT state FROM execution_claims WHERE run_id=?').get(last.run).state,'revoked');
  assert.equal(f.ex.queue('p','codex').length,1);
  const next=f.ex.claimNext('p','codex',{requestId:randomUUID()});
  assert.equal(next.handoffId,result.nextHandoffId);
  assert.ok(f.ex.readContext('p','codex',next).body.includes(view.body));
});

test('正在执行、账号不符、工具调用、需要用户决策和不确定的发送都不可取回',t=>{
  const f=fixture(t);
  f.save(first,'chrome');
  f.save('{"tool":"read_project_file","arguments":{"path":"demo.md"}}');
  f.save(JSON.stringify({summary:'请决定',body:'确认吗',outcome:'decision'}));
  f.stop();
  assert.equal(f.available(),false);
  assert.throws(()=>f.read({action:'preview'}));
  const source=f.save(complete);
  f.active(true);
  assert.equal(f.available(),false);
  f.active(false);
  assert.equal(f.available(),true);
  f.db.prepare("UPDATE gemini_web_tasks SET state='uncertain' WHERE id=?").run(source.id);
  assert.equal(f.available(),false);
});

test('预览不能替代确认，过期、带入正文、交办变化和本机档案被改动均拒绝',t=>{
  const f=fixture(t);
  const source=f.save(complete);
  assert.equal(f.available(),false);
  f.stop();
  const view=f.read({action:'preview'}), input=confirm(view);
  assert.equal(view.earlierAttempt,false);
  assert.throws(()=>f.read({...input,proof:'other'}));
  assert.throws(()=>f.read({...input,expires:Date.now()-1}));
  assert.throws(()=>f.read({...input,body:'override'}));
  f.store.bumpTask('p','q');
  assert.throws(()=>f.read(input),/已变化/);
  const current=confirm(f.read({action:'preview'}));
  writeFileSync(source.file,'not the original');
  assert.throws(()=>f.read(current),/归档/);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM handoff_receipts WHERE handoff_id=?').get(f.h).n,0);
  assert.equal(f.ex.queue('p','codex').length,0);
});

test('可写交办不得套用上次已撤销的执行结果',t=>{
  const f=fixture(t,'edit');
  assert.equal(f.db.prepare('SELECT access FROM delegate_seats WHERE id=?').get(f.h).access,'edit');
  f.save(complete); f.stop(); f.retry(); f.stop();
  assert.equal(f.available(),false);
  assert.throws(()=>f.read({action:'preview'}));
});
