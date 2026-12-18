'use strict';
const byId = id => document.getElementById(id);
const stop = byId('stop'), refresh = byId('refresh'), ack = byId('ack'), confirmBox = byId('confirm');
let checked = false;
let legacy = false;
const set = (id, text) => { byId(id).textContent = text; };
// Older servers do not have a consolidated status endpoint. Use only their
// authenticated, read-only lists and keep counts only. Fail closed on any gap.
async function checkLegacy() {
  const get = async path => {
    const res = await fetch('/api/v1/projects' + path, {cache:'no-store',redirect:'error',signal:AbortSignal.timeout(8000)});
    if (!res.ok) throw Error('未能核对所有在办项目，请稍后重试。');
    return res.json();
  };
  let active = 0, review = 0, count = 0;
  const projects = await get('');
  for (const project of projects) {
    const prefix = '/' + encodeURIComponent(project.projectId);
    const tasks = await get(prefix + '/tasks');
    for (const task of tasks) {
      count++;
      const runs = await get(prefix + '/tasks/' + encodeURIComponent(task.taskId) + '/runs');
      for (const run of runs) {
        if (run.endedAt) continue;
        if (run.state === 'reconciling') review++;
        else active++;
      }
    }
    let before = null;
    const pages = new Set();
    do {
      if (pages.has(before)) throw Error('聊天状态不完整，请重新核对。');
      pages.add(before);
      const data = await get(prefix + '/chat' + (before ? '?before=' + encodeURIComponent(before) : ''));
      active += data.messages.filter(m => m.status === 'claimed' || (m.status === 'open' && !m.awaitingRetry)).length;
      before = data.nextBefore;
    } while (before);
  }
  set('busy', active ? active + ' 项进行中' : '空闲 · 已检查 ' + count + ' 个事项');
  set('guide', '已检查 ' + projects.length + ' 个项目及聊天。另有 ' + review + ' 条历史交办待核对，将保留原记录，不自动重发。' +
    (active ? '请等待在办任务结束。' : '退出前会再次核对。'));
  return active === 0;
}
async function check() {
  checked = false;
  confirmBox.hidden = true;
  ack.checked = false;
  stop.classList.remove('confirm');
  stop.disabled = refresh.disabled = true;
  set('stop', '停止服务');
  set('summary', '正在核对本机服务…');
  try {
    const response = await fetch('/api/v1/system/workbench', {cache:'no-store', redirect:'error'});
    if (response.status === 401) throw Error('请从托盘菜单重新打开「服务与升级」。');
    legacy = response.status === 404;
    if (legacy) {
      const health = await fetch('/api/v1/health', {cache:'no-store'}).then(r => r.json());
      if (health.status !== 'ok' || !health.version) throw Error('无法确认此服务的版本。');
      set('edition', '旧版 · ' + health.version);
      set('busy', '核对中');
      set('feature', '需更新后端');
      set('summary', '新网页已就绪，旧服务仍在运行');
      checked = await checkLegacy();
    } else {
      if (!response.ok) throw Error('服务状态暂不可用。');
      const info = await response.json();
      if (typeof info.active !== 'number' || typeof info.edition !== 'string') throw Error('未取得完整状态。');
      set('edition', info.edition);
      set('profile', info.profile || '本机工作台');
      set('busy', info.active ? info.active + ' 项进行中' : '空闲');
      set('feature', info.teamDiscussion ? '可用' : '需更新后端');
      set('summary', info.active ? '在办任务结束后可停止服务' : '本机工作台运行正常');
      set('guide', '服务仅在本机运行。' + (info.review ? '另有 ' + info.review + ' 条历史交办待核对，未自动重发。' : '无需更新时，返回控制台即可。'));
      checked = info.active === 0;
    }
    stop.disabled = !checked;
  } catch (error) {
    set('summary', error instanceof TypeError ? '无法连接本机服务' : error.message);
    for (const id of ['edition','busy','feature']) set(id, '未确认');
    set('guide', '可双击桌面「主工作台」重新连接。未执行停止操作。');
  } finally { refresh.disabled = false; }
}
ack.onchange = () => { stop.disabled = !checked || !ack.checked; };
refresh.onclick = check;
stop.onclick = async () => {
  if (!checked) return;
  if (confirmBox.hidden) {
    confirmBox.hidden = false;
    stop.disabled = true;
    stop.classList.add('confirm');
    set('stop', '确认停止服务');
    ack.focus();
    return;
  }
  if (!ack.checked) return;
  checked = false;
  refresh.disabled = stop.disabled = true;
  try {
    if (legacy && !await checkLegacy()) throw Error('在办状态有变化。');
    const response = await fetch('/api/v1/system/shutdown', {method:'POST', redirect:'error',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({onlyIdle:true})});
    if (response.status !== 202) throw Error();
    confirmBox.hidden = true;
    set('summary','已收到停止请求，请等待本机服务退出');
    set('busy','正在退出');
    set('guide','服务停止后，单击托盘图标或双击桌面「主工作台」即可重新启动。');
  } catch {
    await check();
    set('summary','未确认停止。请核对本机状态，不要重复启动。');
  }
};
void check();
