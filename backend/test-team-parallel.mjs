import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startHub } from './server.mjs';

const projectId = 'fantasy-game';
const taskId = 'lantern-festival';
const base = '/projects/' + projectId + '/tasks/' + taskId;
const roles = [
  ['world', '世界观', '设计轮回规则和节日传统'],
  ['story', '内容策划', '设计可挽回的失约分支'],
  ['cards', '互动设计', '设计命运卡的取得与消耗'],
  ['architecture', '技术支持', '制定存档格式和事件接口'],
].map(([id, name, duty]) => ({ id, name, duty, member: 'codex' }));
const coordinator = { id: 'lead', name: '总策划', member: 'codex', duty: '核对各岗位交付，整理可实施的版本' };
const plan = { brief: '社区文化节在同一世界展开，主线随开局而变。', roles, coordinator, parallelism: 2 };

// Use an actual Hub, SQLite, operator HTTP routes and each run's own MCP bearer.
// The deterministic stand-in for Codex blocks after claiming, so a passing test
// requires simultaneous *claims*, not just rapidly queued work or fast replies.
async function fixture(t, integrated = true, provider = 'native', secondMember = false) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'team-parallel-')));
  const operatorToken = randomUUID();
  const turns = [];
  const errors = [];
  const runner = {
    members: ['codex'], taskSessionProvider: 'codex-app-server', usesProjectDirectory: true,
    async run(job, hooks) {
      const id = job.resumeSessionId ?? randomUUID();
      const metadata = { provider: this.taskSessionProvider ?? this.teamSessionProvider?.(job.projectId, job.nativeProjectId),
        externalRunId: id, cwd: job.workspaceDir,
        nativeProjectId: job.nativeProjectId };
      const { handoffId, runId, inputVersion } = job;
      const gate = Promise.withResolvers();
      const stop = () => gate.resolve('abort');
      hooks.signal.addEventListener('abort', stop, { once: true });
      try {
        const call = async (name, args, forbidden = false) => {
          const response = await fetch(job.mcpUrl, {
            method: 'POST', headers: { Authorization: 'Bearer ' + job.mcpToken, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call',
              params: { name, arguments: { projectId, handoffId, ...args } } }),
          });
          assert.equal(response.status, 200);
          const { result } = await response.json();
          if (forbidden) {
            assert.ok(result.isError, 'a specialist cannot access another specialist’s assignment');
            return;
          }
          assert.ok(!result.isError, name + ': ' + JSON.stringify(result));
          return result.structuredContent;
        };
        hooks.onSession(metadata);
        hooks.onStarted(metadata);
        const claim = await call('claim_next', { runId, requestId: randomUUID() });
        assert.equal(claim.handoffId, handoffId);
        assert.equal(claim.runId, runId);
        const { claimId } = claim;
        const context = await call('read_context', { claimId });
        assert.equal(context.handoffId, handoffId);
        const tools = async () => {
          const response = await fetch(job.mcpUrl, {
            method: 'POST', headers: { Authorization: 'Bearer ' + job.mcpToken, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/list' }),
          });
          assert.equal(response.status, 200);
          return (await response.json()).result.tools.map(tool => tool.name);
        };
        const turn = { id, runId, handoffId, claimId, context, scope: job.sessionScope, resumed: job.resumeSessionId,
          team: job.team, release: gate.resolve, call, tools };
        turns.push(turn);
        const outcome = await gate.promise;
        if (outcome === 'abort') return { state: 'cancelled', stopConfirmed: true };
        if (outcome === 'interrupted') return { state: 'interrupted', stopConfirmed: false, ...metadata };
        const name = job.team?.name ?? '日常';
        turn.text = turn.result?.body ?? name + '的交付-' + runId;
        const evidenceIds = [];
        if (job.team && outcome === 'complete') {
          const evidence = await call('submit_evidence', { claimId, inputVersion, requestId: randomUUID(),
            name: name + '.md', mimeType: 'text/markdown', text: turn.text });
          turn.evidenceId = evidence.id;
          evidenceIds.push(evidence.id);
        }
        turn.receipt = await call('finish', { claimId, inputVersion, outcome, requestId: randomUUID(), evidenceIds,
          summary: name + '已提交', result: turn.result ?? { body: outcome === 'decision' ? '是否保留轮回记忆？' : turn.text } });
        assert.equal(turn.receipt.accepted, true);
        return { state: 'finished', ...metadata };
      } catch (error) {
        errors.push(error);
        return { state: 'blocked', reason: 'fixture_failed' };
      } finally {
        hooks.signal.removeEventListener('abort', stop);
      }
    },
  };
  if (provider === 'unmanaged') runner.supportsTaskPermissions = false;
  if (!['native','unmanaged'].includes(provider)) delete runner.taskSessionProvider;
  if (provider === 'linked') runner.teamSessionProvider = (project, nativeId) =>
    project === projectId && nativeId === 'fixture-project' ? 'codex-app-server' : undefined;
  const adapters = { codex: async () => ({ state: 'linked', nativeProjectId: 'fixture-project' }) };
  const hub = await startHub({ filename: join(folder, 'hub.sqlite'), runRoot: join(folder, 'runs'),
    operatorToken, port: 0, autoDispatch: false, reportError: error => errors.push(error),
    ...(integrated ? { integrations: { runners: { codex: runner,
      ...(secondMember && {deepseek:{...runner,members:['deepseek'],taskSessionProvider:'deepseek-harness-acp'}}) }, adapters } } : { runner }) });
  t.after(async () => {
    for (const turn of turns) turn.release('abort');
    try { await hub.close(); }
    finally { await rm(folder, { recursive: true, force: true }); }
  });
  async function request(route, body) {
    const response = await fetch(hub.origin + '/api/v1' + route, {
      method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + operatorToken, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
    });
    const data = await response.json();
    assert.ok(response.ok, route + ' ' + response.status + ' ' + JSON.stringify(data));
    return data;
  }
  await request('/projects', { projectId, title: '西幻卡牌', workspaceLabel: provider === 'unbound' ? '尚未关联' : folder });
  await request('/projects/' + projectId + '/tasks', { taskId, title: '社区文化节', goal: plan.brief });
  const api = (tail, body) => request(base + tail, body);
  const launch = (spec = plan) => api('/team', { action: 'launch', requestId: randomUUID(), expectedVersion: 'v1', plan: spec });
  const runs = () => hub.execution.runsFor(projectId, taskId);
  async function until(predicate) {
    const deadline = Date.now() + 5000;
    while (!predicate() && !errors.length && Date.now() < deadline) await delay(8);
    if (errors.length) throw errors[0];
    assert.ok(predicate(), 'unexpected queue state: ' + JSON.stringify(runs().map(r => [r.handoffId, r.state, r.detail])));
  }
  async function start(count) {
    const before = turns.length;
    const initial = runs().length;
    // One scheduler tick can reserve one turn. Go beyond all eight slots to
    // verify the server, rather than the loop count, enforces the active cap.
    for (let i = 0; i < 9; i++) hub.dispatch();
    // Reservations happen synchronously even though starting a client is async.
    assert.equal(runs().length - initial, count, 'bounded concurrency and unmet dependencies');
    await until(() => turns.length === before + count);
    return turns.slice(before);
  }
  async function finish(turn, outcome = 'complete', result) {
    turn.result = result;
    turn.release(outcome);
    await until(() => !!hub.execution.getRun(turn.runId).ended_at);
    assert.equal(hub.execution.getRun(turn.runId).state, 'ended');
  }
  async function interrupt(turn) {
    turn.release('interrupted');
    await until(() => hub.execution.getRun(turn.runId).state === 'reconciling');
    assert.ok(!hub.execution.getRun(turn.runId).ended_at);
  }
  async function daily() {
    const task = await api('');
    await api('/messages', { requestId: randomUUID(), kind: 'quick_dispatch', recipient: 'codex',
      text: '讨论社区文化节。', expectedVersion: task.currentVersion, expectedRevision: task.revision });
    const [turn] = await start(1);
    assert.equal(turn.context.team, undefined);
    await finish(turn);
    return turn;
  }
  return { api, request, launch, start, finish, interrupt, daily, turns, folder };
}

test('project roster → real discussion context → candidate suggestion → reviewed specialists and joined receipts',async t=>{
  const flow=await fixture(t,true,'native',true);
  const path='/projects/'+projectId+'/team-rosters';
  const list=()=>flow.request(path);
  const write=body=>flow.request(path,{requestId:randomUUID(),...body});
  const team=(body)=>flow.api('/team',{requestId:randomUUID(),expectedVersion:'v1',expectedDirectory:flow.folder,...body});
  assert.deepEqual(await list(),{rosters:[]});
  const staffing={name:'两人核对',parallelism:2,roles:[{name:'设计',member:'codex',duty:'检查三行。'},{name:'核对',duty:''}]};
  const [row]=(await write({action:'save',roster:staffing})).rosters;
  assert.deepEqual((await list()).rosters[0],row);
  await flow.start(0);
  const turnId=(await team({action:'discuss',turnId:null,member:'codex',message:'看卡片',staffing})).turns[0].id;
  await write({action:'remove',id:row.id,revision:row.revision});
  assert.deepEqual(await list(),{rosters:[]});
  const [lead]=await flow.start(1);
  assert.deepEqual(lead.context.team.staffing.roles,staffing.roles);
  assert.deepEqual(lead.context.team.staffing.candidates.map(c=>c.id).sort(),['codex','deepseek']);
  await flow.finish(lead,'complete',{body:'请核对。',execution:{route:'roles',brief:'三行卡片'},
    teamPlan:{brief:'三行卡片',roles:[{name:'设计',assignee:'deepseek'},{name:'核对',assignee:'deepseek',duty:'验算。'}]}});
  await flow.start(0);
  const suggestion=(await flow.api('/team')).turns[0];
  assert.deepEqual(suggestion.proposal.roles.map(r=>r.member),['codex','deepseek']);
  await assert.rejects(team({action:'approve',turnId,expectedDirectory:null}),/PROJECT_DIRECTORY_CHANGED/);
  const approved=await team({action:'approve',turnId});
  assert.equal(approved.batches[0].items.length,3);
  const pair=await flow.start(2);
  await Promise.all(pair.map(a=>flow.finish(a)));
  const [summary]=await flow.start(1);
  assert.equal(summary.context.team.results.length,2);
  assert.equal(summary.context.team.readOnly,true);
  await flow.finish(summary);
  assert.equal((await flow.api('/team')).batches[0].status,'completed');
});

for (const action of ['entrust','workflow']) test('discuss → confirm → '+action+' goes through the Hub with a single target and directory', async t=>{
  const flow=await fixture(t,true,'native',true);
  const expectedDirectory=flow.folder;
  const post = body => flow.api('/team', { requestId: randomUUID(), expectedVersion:'v1',expectedDirectory,...body });
  const {turns}=await post({action:'discuss',member:'codex',message:'核对卡片。',turnId:null});
  const [planner]=await flow.start(1);
  await flow.finish(planner,'complete',{body:'按三行交付。',execution:{brief:'三行',route:'lead'}});
  const options=action==='entrust'?{delegationMode:'auto',delegationScope:'text'}:
    {roles:Object.fromEntries(['draft','review','finalize','execute','supervise','approve'].map(k=>[k,'codex'])),autoFinalize:false};
  const command={action,requestId:randomUUID(),turnId:turns[0].id,brief:'改为两行',options};
  await assert.rejects(post({...command,expectedDirectory:null}),/PROJECT_DIRECTORY_CHANGED/);
  const delivery=(await post(command)).turns[0].delivery;
  assert.equal(delivery.brief,command.brief);
  assert.equal((await post(command)).turns[0].delivery.handoffId,delivery.handoffId);
  await assert.rejects(post({...command,requestId:randomUUID()}),/TEAM_DRAFT_UNAVAILABLE/);
  const [lead]=await flow.start(1);
  assert.match(lead.context.body,/改为两行/);
  if(action==='entrust'){
    assert.equal(lead.context.delegation.role,'lead');
    await flow.finish(lead,'complete',{body:'两行交付。'});
    assert.equal((await flow.api('/team')).turns[0].delivery.result,'两行交付。');
  } else assert.equal(delivery.step,'draft');
});

test('unbound projects and runners without sessions allow saving but reject a launch without leaving orphan jobs', async t => {
  for (const [provider, code] of [['unbound', /PROJECT_RUNTIME_UNAVAILABLE/], ['cli', /TEAM_SESSION_UNAVAILABLE/],
    ['unmanaged', /TEAM_PERMISSIONS_UNAVAILABLE/]]) {
    const flow = await fixture(t, true, provider);
    await flow.api('/team', { action: 'save', requestId: randomUUID(), expectedVersion: 'v1', plan });
    await assert.rejects(flow.launch(), code);
    const saved = await flow.api('/team');
    assert.equal(saved.plan.roles.length, 4);
    assert.deepEqual(saved.batches, []);
    await flow.start(0);
  }
});

test('a linked desktop route can identify its native provider per project for concurrent specialist turns', async t => {
  const flow = await fixture(t, true, 'linked');
  await flow.launch({ ...plan, roles: roles.slice(0, 2), coordinator: null });
  const pair = await flow.start(2);
  await Promise.all(pair.map(turn => flow.finish(turn)));
  assert.equal((await flow.api('/team')).batches[0].status, 'completed');
});

async function verifySummary(lead, specialists) {
  assert.equal(lead.team.coordinator, true);
  assert.equal(lead.context.team.results.length, specialists.length);
  for (const specialist of specialists) {
    const item = lead.context.team.results.find(row => row.roleId === specialist.team.roleId);
    assert.equal(item?.handoffId, specialist.handoffId);
    assert.ok(JSON.stringify(item.result).includes(specialist.text));
    assert.ok(item.evidenceIds.includes(specialist.evidenceId));
    const snapshot = await lead.call('read_evidence', { claimId: lead.claimId, evidenceId: specialist.evidenceId });
    assert.equal(snapshot.text, specialist.text);
  }
}

test('director discussion stays read-only, revises privately and launches exactly the latest approved roster once', async t => {
  const flow = await fixture(t);
  const post = body => flow.api('/team', { requestId: randomUUID(), expectedVersion: 'v1', ...body });
  const discuss = (message, turnId = null) => ({ action: 'discuss', member: 'codex', message, turnId });
  const approve = turnId => ({ action: 'approve', turnId });
  const ask = { ...discuss('想做一款带自由探索的西幻角色扮演游戏。'), requestId: randomUUID() };
  const first = await post(ask);
  assert.equal(first.turns.length, 1);
  assert.equal(first.turns[0].message, ask.message);
  assert.equal(first.plan, null);
  assert.deepEqual(first.batches, []);
  assert.deepEqual((await post(ask)).turns, first.turns);
  const [planner] = await flow.start(1);
  assert.equal(planner.team.coordinator, false, 'discussion must not receive final-editor grants');
  assert.equal(planner.context.team.brief, ask.message);
  assert.match(planner.context.body, /teamPlan/);
  const tools = await planner.tools();
  assert.ok(tools.includes('read_project_file'));
  for (const forbidden of ['send_handoff', 'apply_project_patch', 'edit_project_text', 'run_terminal_command']) {
    assert.ok(!tools.includes(forbidden));
  }
  await flow.start(0);
  const id = first.turns[0].id;
  await assert.rejects(post(approve(id)), /TEAM_DRAFT_UNAVAILABLE/);
  await flow.finish(planner, 'complete', { body: '希望第一轮重点讨论什么？' });
  await flow.start(0);
  assert.equal((await flow.api('/team')).turns[0].reply, planner.text);
  const awaiting = await flow.api('');
  assert.equal(awaiting.awaitingTeamReply, true);
  assert.equal(awaiting.currentOwner, 'user');
  assert.notEqual(awaiting.status, 'completed');
  await assert.rejects(post(approve(id)), /TEAM_DRAFT_UNAVAILABLE/);

  const focus = '先梳理从港口前往集市的主线。';
  const oldId = (await post(discuss(focus, id))).turns.at(-1).id;
  const [second] = await flow.start(1);
  assert.equal(second.resumed, planner.id);
  assert.ok(second.context.body.includes(planner.text));
  await flow.finish(second, 'complete', { body: '先由剧情岗整理。', teamPlan: {
    brief: focus, roles: [{ name: '剧情', duty: '整理主线。' }],
  } });
  const old = (await flow.api('/team')).turns.at(-1);
  assert.equal(old.proposal.roles.length, 1);
  await flow.start(0);

  const change = '加一个探索岗，解谜只作为可选支线。';
  const revision = (await post(discuss(change, oldId))).turns.at(-1).id;
  const [third] = await flow.start(1);
  assert.equal(third.resumed, planner.id);
  assert.ok(third.context.body.includes(focus));
  assert.ok(third.context.body.includes(old.proposal.roles[0].duty));
  const final = { brief: focus + change, parallelism: 2,
    roles: [{ name: '剧情', duty: '标注两处主线事件。' }, { name: '探索', duty: '提供可自由探索的两条路线。' }] };
  await flow.finish(third, 'complete', { body: '两岗并行，交齐后我再核对。', teamPlan: final });
  const pending = await flow.api('/team');
  assert.deepEqual(pending.turns.map(turn => turn.id), [id, oldId, revision]);
  assert.equal(pending.plan, null);
  assert.deepEqual(pending.batches, []);
  await assert.rejects(post(approve(oldId)), /TEAM_TURN_CHANGED/);
  await assert.rejects(post({ action:'launch', plan:old.proposal, turnId:oldId }), /TEAM_TURN_CHANGED/);
  await assert.rejects(post({ action:'launch', plan:{...pending.turns.at(-1).proposal,readOnly:false}, turnId:revision }), /INVALID_TEAM_PLAN/);
  await assert.rejects(post(discuss('过期窗口', oldId)), /TEAM_TURN_CHANGED/);
  await assert.rejects(post({ ...approve(revision), plan }), /INVALID_TEAM_PLAN/);
  await assert.rejects(post({ ...approve(revision), roleIds: ['story'] }), /INVALID_TEAM_PLAN/);
  await flow.start(0);

  const approval = { ...approve(revision), requestId: randomUUID() };
  const approved = await post(approval);
  const [batch] = approved.batches;
  assert.deepEqual(approved.plan, pending.turns.at(-1).proposal);
  assert.equal(approved.turns.at(-1).launchedBatchId, batch.id);
  assert.equal(batch.brief, final.brief);
  assert.equal(batch.items.length, 3);
  assert.deepEqual(batch.items.filter(item => !item.coordinator).map(({ name, duty }) => ({ name, duty })), final.roles);
  assert.equal(batch.items.find(item => item.coordinator).status, 'waiting_dependencies');
  assert.deepEqual((await post(approval)).batches, approved.batches);
  await assert.rejects(post({ ...approval, turnId: oldId }), /REQUEST_CONFLICT/);
  await assert.rejects(post(approve(revision)), /TEAM_DRAFT_UNAVAILABLE/);
  const pair = await flow.start(2);
  const liveStatus = await flow.request('/system/workbench');
  assert.equal((await flow.api('')).teamActivity, '已交付 0/2');
  assert.equal(liveStatus.readOnlyTeam, true);
  assert.equal(liveStatus.active, 2);
  await assert.rejects(flow.request('/system/shutdown', { onlyIdle:true }), /WORKBENCH_BUSY/);
  for (const specialist of pair) {
    assert.equal(specialist.context.team.brief, final.brief);
    assert.equal(specialist.context.team.duty, final.roles.find(role => role.name === specialist.team.name).duty);
    assert.ok(!specialist.context.body.includes(planner.text));
  }
  await flow.finish(pair[1]);
  assert.equal((await flow.api('')).teamActivity, '已交付 1/2');
  await flow.start(0);
  await flow.finish(pair[0]);
  const [lead] = await flow.start(1);
  assert.equal((await flow.api('')).teamActivity, '汇总中');
  await verifySummary(lead, pair);
  assert.equal(batch.readOnly, true);
  assert.equal(lead.team.readOnly, true);
  assert.equal(lead.context.team.readOnly, true);
  assert.ok(!(await lead.tools()).some(name => ['edit_project_text', 'apply_project_patch', 'run_terminal_command',
    'run_project_test', 'inspect_browser_page', 'write_external_file', 'send_handoff'].includes(name)));
  await lead.call('edit_project_text', { claimId: lead.claimId, requestId: randomUUID(),
    path:'trial.txt', oldText:'a', newText:'b' }, true);
  await flow.finish(lead);
  const done = await post(approval);
  assert.equal(done.batches.length, 1);
  assert.equal(done.batches[0].status, 'completed');
  assert.equal(done.batches[0].items.find(item => item.coordinator).result, lead.text);
  assert.equal((await flow.api('')).teamActivity, '已汇总');
  for (const item of done.batches[0].items) {
    assert.equal(item.claimCount, 1);
    assert.ok(item.receiptId && item.receivedAt && item.runId);
    assert.equal(item.evidence?.[0]?.id, item.evidenceIds[0]);
    assert.equal(item.evidence[0].accessStatus, 'authorized');
    assert.equal(item.evidence[0].authorization.granted, true);
    assert.ok(item.evidence[0].authorization.taskId);
  }
  assert.equal((await flow.api('')).status, 'completed');
  assert.equal((await flow.api('')).awaitingTeamReply, undefined);
  await flow.start(0);
  await post(discuss('按上一轮汇总修订第一段。', revision));
  const [again] = await flow.start(1);
  assert.ok(again.context.body.includes(lead.text));
  assert.equal(again.resumed, planner.id);
  await flow.finish(again, 'complete', { body: '请确认是否沿用上一版主线。' });
});

test('a malformed director draft is non-actionable and assistants cannot set routes, models or grants', async t => {
  const flow = await fixture(t);
  const post = body => flow.api('/team', { requestId: randomUUID(), expectedVersion: 'v1', ...body });
  const discuss = turnId => post({ action: 'discuss', member: 'codex', message: '给出完整的分工。', turnId });
  const first = (await discuss(null)).turns[0].id;
  const [planner] = await flow.start(1);
  await flow.finish(planner, 'complete', { body: '草案缺少岗位职责。', teamPlan: {
    brief: '用户未确认', roles: [{ name: '玩法' }],
  } });
  const bad = (await flow.api('/team')).turns[0];
  assert.equal(bad.proposal, undefined);
  assert.ok(bad.detail);
  await assert.rejects(post({ action: 'approve', turnId: first }), /TEAM_DRAFT_UNAVAILABLE/);
  await flow.start(0);
  await discuss(first);
  const [next] = await flow.start(1);
  const injected = { id: 'override', member: 'deepseek', model: 'foreign', effort: 'high', projectWrite: true };
  await flow.finish(next, 'complete', { body: '请核对。', teamPlan: {
    brief: '梳理设定', parallelism: 1, roles: [{ name: '玩法', duty: '核对行动规则', ...injected }],
    coordinator: { name: '覆写负责人', ...injected },
  } });
  const view = await flow.api('/team');
  const draft = view.turns.at(-1).proposal;
  for (const role of [...draft.roles, draft.coordinator]) {
    assert.equal(role.member, 'codex');
    assert.notEqual(role.id, injected.id);
    assert.equal(role.model, undefined);
    assert.equal(role.effort, undefined);
    assert.equal(role.projectWrite, undefined);
  }
  assert.equal(draft.coordinator.name, '总策划');
  assert.deepEqual(view.batches, []);
  await flow.start(0);
});

test('sixteen specialists use eight slots in two waves, then all receipts reach one independent coordinator', async t => {
  const flow = await fixture(t);
  const roster = Array.from({ length: 16 }, (_, i) => ({
    id: 'job-' + i, name: '岗位' + i, duty: '核对分支' + i, member: 'codex',
  }));
  const spec = { ...plan, roles: roster, parallelism: 8 };
  const batch = (await flow.launch(spec)).batches[0];
  assert.equal(batch.items.length, 17);
  const first = await flow.start(8);
  await flow.start(0);
  await Promise.all(first.map(turn => flow.finish(turn)));
  const second = await flow.start(8);
  await Promise.all(second.slice(1).map(turn => flow.finish(turn)));
  await flow.start(0);
  await flow.finish(second[0]);
  const [lead] = await flow.start(1);
  const specialists = [...first, ...second];
  assert.deepEqual(new Set(specialists.map(turn => turn.team.roleId)), new Set(roster.map(role => role.id)));
  assert.equal(new Set([...specialists, lead].map(turn => turn.id)).size, 17);
  await verifySummary(lead, specialists);
  await flow.finish(lead);
  await flow.start(0);
  assert.equal((await flow.api('/team')).batches[0].status, 'completed');
});

test('four Codex specializations overlap up to their cap, join only after the slowest receipt and resume by role', async t => {
  const flow = await fixture(t);
  const original = await flow.daily();
  const batch = (await flow.launch()).batches[0];
  assert.equal(batch.items.length, 5);
  const [slow, fast] = await flow.start(2);
  assert.notEqual(slow.claimId, fast.claimId);
  assert.notEqual(slow.handoffId, fast.handoffId);
  await slow.call('read_context', { handoffId: fast.handoffId, claimId: fast.claimId }, true);
  await flow.start(0);
  await flow.finish(fast);
  await slow.call('read_evidence', { claimId: slow.claimId, evidenceId: fast.evidenceId }, true);
  await slow.call('finish', { claimId: slow.claimId, inputVersion: slow.context.inputVersion,
    requestId: randomUUID(), result: { body: '跨岗证据不应被接收' }, evidenceIds: [fast.evidenceId] }, true);
  const [third] = await flow.start(1);
  await flow.finish(third);
  const [fourth] = await flow.start(1);
  await flow.finish(fourth);
  await flow.start(0);
  const specialists = [slow, fast, third, fourth];
  assert.deepEqual(new Set(specialists.map(row => row.team.roleId)), new Set(roles.map(role => role.id)));
  for (const turn of specialists) {
    assert.equal(turn.team.batchId, batch.id);
    assert.equal(turn.context.team.roleId, turn.team.roleId);
    assert.equal(turn.context.team.name, roles.find(role => role.id === turn.team.roleId).name);
    assert.equal(turn.resumed, undefined);
    assert.match(turn.scope, /^team:/);
  }
  await flow.finish(slow);
  const [lead] = await flow.start(1);
  await verifySummary(lead, specialists);
  assert.equal(new Set([original, ...specialists, lead].map(turn => turn.id)).size, 6);
  await flow.finish(lead);
  assert.equal((await flow.api('/team')).batches[0].status, 'completed');
  assert.equal((await flow.daily()).resumed, original.id);

  // Reverse the editors and change the common goal. Neither the list index nor
  // the latest daily thread may be used to identify a returning specialist.
  const next = (await flow.launch({ ...plan, roles: [...roles].reverse(), brief: '为社区文化节补上次日剧情。', parallelism: 4 })).batches[0];
  assert.notEqual(next.id, batch.id);
  const returned = await flow.start(4);
  for (const turn of returned) {
    assert.equal(turn.resumed, specialists.find(row => row.team.roleId === turn.team.roleId).id);
    assert.equal(turn.team.batchId, next.id);
  }
  await Promise.all(returned.map(turn => flow.finish(turn)));
  const [secondLead] = await flow.start(1);
  assert.equal(secondLead.resumed, lead.id);
  await verifySummary(secondLead, returned);
  await flow.finish(secondLead);
  await flow.start(0);
  assert.equal((await flow.api('/sessions')).length, 6);
});

test('one unconfirmed stop occupies one slot without blocking independent specialists or releasing the coordinator', async t => {
  const flow = await fixture(t);
  const batch = (await flow.launch()).batches[0];
  const [uncertain, sibling] = await flow.start(2);
  await flow.interrupt(uncertain);
  await flow.start(0);
  await flow.finish(sibling);
  const [third] = await flow.start(1);
  await flow.start(0);
  await flow.finish(third);
  const [fourth] = await flow.start(1);
  await flow.finish(fourth);
  await flow.start(0);

  const pending = (await flow.api('/team')).batches[0];
  assert.equal(pending.id, batch.id);
  assert.equal(pending.status, 'attention');
  assert.equal(pending.items.find(item => item.handoffId === uncertain.handoffId).status, 'reconciling');
  assert.equal(pending.items.find(item => item.coordinator).status, 'waiting_dependencies');
  assert.deepEqual(new Set(flow.turns.map(turn => turn.team.roleId)), new Set(roles.map(role => role.id)));
  for (const turn of [sibling, third, fourth]) {
    const delivered = pending.items.find(item => item.handoffId === turn.handoffId);
    assert.equal(delivered.status, 'completed');
    assert.deepEqual(delivered.evidenceIds, [turn.evidenceId]);
  }
});

test('a specialist decision holds the coordinator until the operator continues that same role', async t => {
  const flow = await fixture(t, false);
  await flow.launch({ ...plan, roles: roles.slice(0, 2) });
  const [question, ready] = await flow.start(2);
  await flow.finish(question, 'decision');
  await flow.finish(ready);
  await flow.start(0);
  const task = await flow.api('');
  const note = '保留已经作出的承诺。';
  const reply = await flow.api('/control', { action: 'resolve_handoff_decision', requestId: randomUUID(),
    handoffId: question.handoffId, receiptId: question.receipt.receiptId, resolution: 'continue', note,
    expectedVersion: task.currentVersion, expectedRevision: task.revision });
  const [continued] = await flow.start(1);
  assert.equal(continued.handoffId, reply.nextHandoffId);
  assert.equal(continued.team.roleId, question.team.roleId);
  assert.equal(continued.resumed, question.id);
  assert.equal(continued.context.decisionReply.note, note);
  await flow.start(0);
  await flow.finish(continued);
  const [lead] = await flow.start(1);
  await verifySummary(lead, [continued, ready]);
  await flow.finish(lead);
  assert.equal((await flow.api('/team')).batches[0].status, 'completed');
});

test('a saved team without a coordinator can run serially and reopen only selected specialties', async t => {
  const flow = await fixture(t);
  const serial = { ...plan, coordinator: null, roles: roles.slice(0, 3), parallelism: 1 };
  await flow.api('/team', { action: 'save', requestId: randomUUID(), expectedVersion: 'v1', plan: serial });
  const saved = await flow.api('/team');
  assert.deepEqual(saved.plan.roles.map(role => role.id), ['world', 'story', 'cards']);
  assert.equal(saved.batches.length, 0);
  await flow.start(0);
  const launch = { action: 'launch', requestId: randomUUID(), expectedVersion: 'v1', plan: serial };
  const first = await flow.api('/team', launch);
  assert.equal((await flow.api('/team', launch)).batches[0].id, first.batches[0].id);
  const original = new Map();
  for (let i = 0; i < serial.roles.length; i++) {
    const [turn] = await flow.start(1);
    original.set(turn.team.roleId, turn.id);
    await flow.start(0);
    await flow.finish(turn);
  }
  assert.equal(original.size, serial.roles.length);
  await flow.start(0);
  const done = await flow.api('/team');
  assert.equal(done.batches.length, 1);
  assert.equal(done.batches[0].status, 'completed');
  const partial = { ...serial, parallelism: 2, roles: [roles[1], { ...roles[0], name: '历史与地理', duty: '重绘地图' }, roles[2]] };
  await flow.api('/team', { action: 'launch', requestId: randomUUID(), expectedVersion: 'v1', plan: partial,
    roleIds: ['world', 'story'] });
  const selected = await flow.start(2);
  assert.equal(selected.find(turn => turn.team.roleId === 'story').resumed, original.get('story'));
  assert.equal(selected.find(turn => turn.team.roleId === 'world').resumed, undefined);
  await Promise.all(selected.map(turn => flow.finish(turn)));
  await flow.start(0);
  const repeated = await flow.api('/team');
  assert.equal(repeated.batches[0].status, 'completed');
  assert.equal(repeated.batches[0].items.length, 2);
  assert.equal(repeated.plan.roles.length, 3);
});

test('closing one specialist’s question cancels only its dependent summary and allows a new round', async t => {
  const flow = await fixture(t);
  const spec = { ...plan, roles: roles.slice(0, 2) };
  await flow.launch(spec);
  const [question, sibling] = await flow.start(2);
  await flow.finish(question, 'decision');
  const task = await flow.api('');
  await flow.api('/control', { action: 'resolve_handoff_decision', requestId: randomUUID(),
    handoffId: question.handoffId, receiptId: question.receipt.receiptId, resolution: 'close',
    expectedVersion: task.currentVersion, expectedRevision: task.revision });
  await flow.finish(sibling);
  await flow.start(0);
  const closed = (await flow.api('/team')).batches[0];
  assert.equal(closed.status, 'cancelled');
  assert.equal(closed.items.find(item => item.coordinator).status, 'cancelled');
  assert.equal(closed.items.find(item => item.handoffId === sibling.handoffId).status, 'completed');
  const fresh = await flow.launch({ ...spec, coordinator: null });
  assert.notEqual(fresh.batches[0].id, closed.id);
  const restarted = await flow.start(2);
  await Promise.all(restarted.map(turn => flow.finish(turn)));
  assert.equal((await flow.api('/team')).batches[0].status, 'completed');
});
