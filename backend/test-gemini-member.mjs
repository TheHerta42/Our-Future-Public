import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';
import { HubError } from './store.mjs';

const live = process.env.OUR_FUTURE_GEMINI_MEMBER_ACCEPTANCE === 'live';
const roles = Object.fromEntries(['draft','review','finalize','execute','supervise','approve'].map(s => [s, 'gemini']));

async function fixture(t, responder, real = false, probeModels, preflight) {
  const root = real ? resolve('workspace/gemini-acceptance', 'member-' + randomUUID()) : await mkdtemp(join(tmpdir(), 'gemini-member-'));
  const directory = join(root, 'project');
  await mkdir(directory, { recursive: true });
  const token = randomUUID();
  const hub = await startHub({ filename: real ? join(root,'hub.sqlite') : ':memory:', port: 0, operatorToken: token, runRoot: join(root, 'runs'),
    geminiMember: true, autoDispatch: true,
    ...(!real && { geminiDownloadDir: join(root,'downloads'), geminiBrowser: async ({slot,probeOnly}) => {
      if (probeOnly) return { modelCapabilities: async () => probeModels?.(slot), close: async () => {} };
      let answer;
      return { targetId: randomUUID(), submit: async (prompt, signal, sending, requestedModel) => {
        signal.throwIfAborted(); preflight?.(prompt); sending(); answer = await responder(slot, prompt, requestedModel);
      }, read: async () => ({status:'done', text:typeof answer==='string'?answer:JSON.stringify(answer)}),
      collect: async () => [], cancel: async () => true, close: async () => {} };
    } }) });
  t.after(async () => { await hub.close(); if (!real) await rm(root, { recursive:true, force:true }); });
  async function api(path, body, status) {
    const response = await fetch(hub.origin + '/api/v1' + path, { method: body ? 'POST' : 'GET',
      headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}, ...(body && { body: JSON.stringify(body) }) });
    const data = await response.json();
    if (status === undefined) assert.ok(response.ok, JSON.stringify(data));
    else assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  const {workspaceId} = await api('/workspaces', {name:'云端成员验收',directory});
  const project = await api('/projects', {projectId:'peer',title:'云端成员验收', workspaceId});
  assert.ok(project.activeMembers.includes('gemini'));
  assert.ok((await api('/projects/peer/connections')).apps.find(a => a.member === 'gemini').runnable);
  async function receipts(count) {
    const deadline = Date.now() + (real ? 900000 : 18000);
    while (Date.now() < deadline) {
      const rows = hub.store.db.prepare(`SELECT h.step,h.recipient,r.receipt_id,r.body FROM execution_receipt_history r
        JOIN handoffs h USING(handoff_id) WHERE h.project_id='peer' AND r.accepted=1 ORDER BY r.rowid`).all();
      if (rows.length >= count) return rows;
      const issue = hub.store.db.prepare("SELECT state,last_error FROM outbox WHERE last_error IS NOT NULL").get();
      if (issue) throw Error(JSON.stringify(issue));
      await delay(real ? 1000 : 35);
    }
    const states = hub.store.db.prepare('SELECT h.step,h.status,o.state,o.last_error FROM handoffs h LEFT JOIN outbox o USING(handoff_id)').all();
    throw Error('等待成员回执超时 ' + JSON.stringify(states));
  }
  return {hub, api, directory, receipts, root};
}

for(const change of [false,true]) test('多轮资料读取后停在发送前，'+(change?'文件变动则停止':'按原单接续一次'), async t=>{
  const a='材料一', b='一二三🦊  乙\r\n'.repeat(6000);
  let attempts=0;
  const sent=[];
  const f=await fixture(t,(slot,prompt)=>{
    assert.equal(slot,'edge');
    sent.push(prompt);
    const path=sent.length===1?'a.txt':sent.length===2?'b.txt':null;
    return path ? {tool:'read_project_file',arguments:{path}} : {summary:'交回',body:'已汇总',outcome:'complete'};
  },false,undefined,()=>{if(++attempts===3 || attempts===4) throw new HubError(409,'GEMINI_TASKS_SEND_TIMEOUT','发送前失败');});
  await writeFile(join(f.directory,'a.txt'),a);
  await writeFile(join(f.directory,'b.txt'),b);
  await f.api('/projects/peer/tasks',{taskId:'again',title:'核对资料',goal:'读两个文件再核对。',
    currentOwner:'gemini',launchMembers:['gemini'],geminiSlot:'edge'});
  const db=f.hub.store.db;
  const status=()=>db.prepare("SELECT state,last_error FROM outbox WHERE handoff_id IN (SELECT handoff_id FROM handoffs WHERE task_id='again')").get();
  async function waitFor(code) {
    for(let i=0;i<160;i++){ if(status()?.last_error===code) return; await delay(40); }
    assert.fail(JSON.stringify(status()));
  }
  await waitFor('gemini_tasks_send_timeout');
  const task=f.hub.store.getTask('peer','again');
  assert.equal(task.dispatch.detail,'gemini_resume_reads');
  assert.equal(sent.length,2);
  if(change) await writeFile(join(f.directory,'b.txt'),'新版');
  const id=task.dispatch.handoffId;
  f.hub.execution.control('peer','again','user',{requestId:randomUUID(),action:'recover',handoffId:id,
    expectedVersion:'v1',expectedRevision:task.revision,discardRunningClaim:true});
  if(change) {
    await waitFor('gemini_read_context_changed');
    assert.equal(attempts,3);
    assert.equal(sent.length,2);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM handoff_receipts WHERE handoff_id=?').get(id).n,0);
  } else {
    await waitFor('gemini_tasks_send_timeout');
    const after=f.hub.store.getTask('peer','again');
    assert.equal(after.dispatch.detail,'gemini_resume_reads');
    assert.equal(after.dispatch.canRetry,true);
    f.hub.execution.control('peer','again','user',{requestId:randomUUID(),action:'retry_dispatch',handoffId:id,
      expectedVersion:'v1',expectedRevision:after.revision});
    await f.receipts(1);
    assert.equal(attempts,5);
    assert.equal(sent.length,3);
    assert.ok(sent[2].includes(a));
    const file=JSON.parse(sent[2].split('\n\n').at(-1)).result;
    assert.equal(file.partial,true);
    assert.equal(file.totalLines,6001);
    assert.ok(sent[2].length<=29000);
    assert.equal(file.ranges[0].startLine,1);
    assert.equal(file.ranges[0].text,b.split('\r\n').slice(0,file.ranges[0].endLine).join('\n'));
    assert.equal(db.prepare('SELECT SUM(counted) n FROM gemini_web_tasks WHERE handoff=?').get(id).n,3);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM timeline_events WHERE handoff_id=? AND status='gemini_reads_restored'").get(id).n,2);
  }
});

test('超长文件按需补读具体行，原始权限保持不变，正文不越过编辑区上限',async t=>{
  const fragments=Array.from({length:5500},(_,i)=>'正文 '+(i+1)+'：天地玄黄');
  const sent=[];
  const f=await fixture(t,(_,prompt)=>{
    sent.push(prompt);
    if(sent.length===1) return {tool:'read_project_file',arguments:{path:'source.txt'}};
    if(sent.length===2) return {tool:'read_project_file',arguments:{path:'source.txt',startLine:5495,endLine:5498}};
    return {summary:'完成',body:'已查对',outcome:'complete'};
  });
  await writeFile(join(f.directory,'source.txt'),fragments.join('\n'));
  await f.api('/projects/peer/tasks',{taskId:'paging',title:'提取段落',goal:'核对第3300、3410–3411行。',currentOwner:'gemini',
    launchMembers:['gemini'],geminiSlot:'edge'});
  await f.receipts(1);
  assert.equal(sent.length,3);
  assert.ok(sent.every(s=>s.length<=29000));
  assert.ok(sent[1].includes('正文 3300：') && sent[1].includes('正文 3411：') && !sent[1].includes('正文 5495：'));
  const last=JSON.parse(sent[2].split('\n\n').at(-1)).result;
  assert.deepEqual(last.ranges,[{startLine:5495,endLine:5498,text:fragments.slice(5494,5498).join('\n')}]);
  assert.equal(await readFile(join(f.directory,'source.txt'),'utf8'),fragments.join('\n'));
});

test('旧版空目标就绪请求只投递一次，不加项目资料、工具或其他成员的消息', async t => {
  const calls = [];
  const f = await fixture(t, (slot, prompt) => {
    calls.push({slot, prompt});
    return {summary:'就绪',body:'已就绪，等待后续要求',outcome:'complete'};
  });
  await f.api('/projects/peer/tasks', {taskId:'hello',title:'会话检查', currentOwner:'gemini',
    launchMembers:['gemini'],geminiSlot:'chrome'});
  const [receipt] = await f.receipts(1);
  assert.equal(receipt.recipient,'gemini');
  assert.equal(JSON.parse(receipt.body).body,'已就绪，等待后续要求');
  assert.equal(calls.length,1);
  assert.equal(calls[0].slot,'chrome');
  assert.match(calls[0].prompt, /本条只确认就绪/);
  assert.doesNotMatch(calls[0].prompt, /read_project_file|previousReplies|projectId|handoffId|可用工具|workspace|directory/i);
});

test('公式被网页排成多行时只请求一次，工具读取不会冒充最终回执',async t=>{
  let calls=0;
  const fx=await fixture(t,async()=>{
    calls++;
    return '{"summary":"检查完成","body":"可见掩码\\n\n𝑀\n𝑣\nM\nv\n\t\u200b\n\n。","outcome":"complete"}';
  });
  await fx.api('/projects/peer/tasks',{taskId:'formulas',title:'校对公式',goal:'检查下标',
    currentOwner:'gemini',launchMembers:['gemini'],geminiSlot:'edge'});
  const [receipt]=await fx.receipts(1);
  const result=JSON.parse(receipt.body);
  assert.equal(result.body,'可见掩码\nM_v。');
  assert.equal(result.renderedReply.layoutRepaired,true);
  assert.equal(calls,1);
  const statuses=fx.hub.store.db.prepare("SELECT status,a.phase FROM timeline_events e JOIN timeline_activity a USING(event_id) WHERE e.task_id='formulas'").all();
  assert.equal(statuses.filter(s=>s.status==='gemini_reply_read' && s.phase==='working').length,1);
  assert.equal(statuses.filter(s=>s.phase==='done').length,1);
});

test('创建事项可直接启动Gemini并由第二账号修改指定文件、提交成员回执', async t => {
  const expected = 'PEER-' + randomUUID().slice(0,8);
  const replies = [{tool:'read_project_file',arguments:{path:'target.txt'}},
    {tool:'edit_project_text',arguments:{path:'target.txt',oldText:'before',newText:expected}},
    {summary:'已按交办修改指定文件。',body:'target.txt 已更新。'}];
  const f = await fixture(t, (slot, prompt) => {
    assert.equal(slot, 'chrome');
    assert.ok(!prompt.includes('/mcp'));
    return replies.shift();
  }, live);
  await writeFile(join(f.directory,'target.txt'),'before');
  await writeFile(join(f.directory,'control.txt'),'untouched');
  const created = await f.api('/projects/peer/tasks',{taskId:'daily',title:'单文件修改验收',
    goal:`请用 read_project_file 读取 target.txt，再用 edit_project_text 把 before 替换为 ${expected}，只修改该文件。成功后提交简短回执。`,
    currentOwner:'gemini',launchMembers:['gemini'],geminiSlot:'chrome'});
  assert.equal(created.currentOwner,'gemini');
  const [receipt] = await f.receipts(1);
  assert.equal(receipt.recipient,'gemini');
  assert.equal(await readFile(join(f.directory,'target.txt'),'utf8'),expected);
  assert.equal(await readFile(join(f.directory,'control.txt'),'utf8'),'untouched');
  if (live) {
    await writeFile(join(f.root,'receipt.json'),JSON.stringify({account:'chrome',expected,control:'untouched',receipt}, null, 2));
    t.diagnostic(f.root);
  }
});

test('同一成员可承担六岗，正常事项的六份回执独立于初拟工具的三次限额', async t => {
  const f = await fixture(t, (slot, prompt) => {
    assert.equal(slot,'edge');
    const assignment = JSON.parse(prompt.split('\n\n交办 ')[1].split('\n\n可用工具 ')[0]);
    return {summary:'已核对 ' + assignment.step,body:'交接 ' + assignment.step,
      ...(['draft','finalize'].includes(assignment.step) && {requiredChecks:['file']}),
      ...(assignment.step === 'supervise' && {passedChecks:['file']})};
  });
  await f.api('/projects/peer/tasks',{taskId:'six',title:'六岗回执',goal:'检查交接',currentOwner:'gemini',
    workflow:{ roles, autoFinalize:false }});
  const rows = await f.receipts(6);
  assert.deepEqual(rows.map(row => row.step), Object.keys(roles));
  assert.ok(rows.every(row => row.recipient === 'gemini'));
  assert.equal((await f.api('/projects/peer/tasks/six')).status,'completed');
});

test('新事项按云端账号提供模型，选定模型保存并用于同一交办的每轮发送', async t => {
  const edge = JSON.stringify(['Gemini Tasks', 'Hydrogen']);
  const chromeDefault = JSON.stringify(['Gemini Tasks', 'Gemini 2.5 Pro']);
  const chrome = JSON.stringify(['Gemini Tasks', 'Gemini 3 Pro']);
  const submits = [];
  const f = await fixture(t, (slot, prompt, requestedModel) => {
    submits.push({slot, requestedModel});
    return submits.length === 1
      ? {tool:'read_project_file',arguments:{path:'target.txt'}}
      : {summary:'已读取目标。',body:'只返回交办回执。'};
  }, false, slot => slot === 'edge'
    ? {authStatus:'authenticated',current:edge,candidates:[edge]}
    : {authStatus:'authenticated',current:chromeDefault,candidates:[chromeDefault,chrome]});
  await writeFile(join(f.directory,'target.txt'),'model-check');
  const capabilityPath = '/projects/peer/models?member=gemini';
  assert.deepEqual((await f.api(capabilityPath)).candidates, [edge]);
  const models = await f.api(capabilityPath + '&geminiSlot=chrome');
  assert.deepEqual(models.candidates, [chromeDefault,chrome]);
  assert.equal(models.defaultModel, chromeDefault);
  assert.equal(models.switchSupported, true);
  await f.api(capabilityPath + '&geminiSlot=other', undefined, 400);

  const task = {taskId:'model',title:'模型选择',goal:'先读取 target.txt 再回执。',
    currentOwner:'gemini',launchMembers:['gemini'],memberModels:{gemini:chrome}};
  await f.api('/projects/peer/tasks', {...task,geminiSlot:'edge'}, 409);
  assert.equal(submits.length, 0);
  const created = await f.api('/projects/peer/tasks', {...task,geminiSlot:'chrome'});
  assert.equal(created.geminiSlot, 'chrome');
  assert.deepEqual(created.memberModels, {gemini:chrome});
  await f.receipts(1);
  assert.deepEqual(submits, Array.from({length:2}, () => ({slot:'chrome',requestedModel:chrome})));
  const taskModels = await f.api('/projects/peer/tasks/model/models?member=gemini&geminiSlot=edge');
  assert.deepEqual(taskModels.candidates, [chromeDefault,chrome]);
});

test('手动刷新当前账号可跳过缓存，不提交任务', async t => {
  let probes=0;
  const f=await fixture(t,()=>{throw new Error('不得发送');},false,slot=>{
    probes++;
    const current=JSON.stringify(['Gemini Tasks',slot+' '+probes]);
    return {authStatus:'authenticated',current,candidates:[current]};
  });
  const path='/projects/peer/models?member=gemini&geminiSlot=chrome';
  const initial=await f.api(path);
  assert.deepEqual((await f.api(path)).candidates,initial.candidates);
  assert.equal(probes,1);
  const next=await f.api(path+'&refresh=1');
  assert.notDeepEqual(next.candidates,initial.candidates);
  assert.equal(probes,2);
});

test('两路云端使用不同专用浏览器真正并行，同一浏览器的后续任务排队',async t=>{
  const simultaneous=new Set(), calls=[];
  let peak=0;
  const both=Promise.withResolvers(), release=Promise.withResolvers();
  const f=await fixture(t,async(slot,prompt)=>{
    assert.equal(simultaneous.has(slot),false);
    simultaneous.add(slot);
    calls.push(slot);
    peak=Math.max(peak,simultaneous.size);
    if(simultaneous.size===2) both.resolve();
    await release.promise;
    simultaneous.delete(slot);
    return {summary:'已交回 '+slot,body:slot+' 的文字成果',outcome:'complete'};
  });
  try {
    for(const [taskId,geminiSlot] of [['first','chrome'],['another','edge'],['last','chrome']]) {
      await f.api('/projects/peer/tasks',{taskId,title:'只做文字 '+taskId,goal:'回一个字',
        currentOwner:'gemini',launchMembers:['gemini'],geminiSlot});
    }
    await Promise.race([both.promise,delay(5000,null,{ref:false}).then(()=>{
      const report=f.hub.store.db.prepare(`SELECT h.task_id,h.status,o.state,o.last_error,
        json_extract(r.metadata,'$.cloudSlot') AS account,g.state AS browser FROM handoffs h JOIN outbox o USING(handoff_id)
        LEFT JOIN execution_runs r ON r.run_id=o.run_id LEFT JOIN gemini_web_tasks g ON g.handoff=h.handoff_id`).all();
      throw Error('没有同时接单 '+JSON.stringify({calls,report}));
    })]);
    const state=await f.api('/system/gemini-slot');
    assert.deepEqual(state.busySlots,{chrome:true,edge:true});
    assert.equal(calls.length,2);
  } finally { release.resolve(); }
  const rows=await f.receipts(3);
  assert.equal(peak,2);
  assert.equal(rows.length,3);
  assert.equal(calls.filter(s=>s==='chrome').length,2);
});
