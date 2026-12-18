'use strict';

const { execFile } = require('node:child_process');
const { createServer } = require('node:net');
const { promisify } = require('node:util');
const { join } = require('node:path');
const { paths } = require('./publicData.cjs');

const origin = 'http://127.0.0.1:4318';
const pages = Object.freeze({
  home: '/?source=hub',
  chat: '/chat.html?project=our-future-daily',
  service: '/service.html',
});

function canBind(port = 4318) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', error => {
      if (error.code === 'EADDRINUSE' || error.code === 'EACCES') resolve(false);
      else reject(error);
    });
    server.listen({ port, host:'127.0.0.1', exclusive:true }, () => server.close(() => resolve(true)));
  });
}

// A public health response alone cannot distinguish an unpacked copy from the main library.
function libraryPid(root) {
  const { DatabaseSync } = require('node:sqlite');
  let db;
  try {
    db = new DatabaseSync(paths(root).target, {readOnly:true, timeout:1000});
    return db.prepare('SELECT pid FROM hub_lease WHERE singleton=1').get()?.pid;
  } catch { return null; }
  finally { db?.close(); }
}

async function listenerPid() {
  if (process.platform !== 'win32') return null;
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const {stdout} = await promisify(execFile)(shell, ['-NoLogo','-NoProfile','-NonInteractive','-Command',
    '(Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 4318 -State Listen -ErrorAction SilentlyContinue).OwningProcess'],
    {windowsHide:true, timeout:9000, maxBuffer:2048});
  return /^\d+$/.test(stdout.trim()) ? Number(stdout.trim()) : null;
}

async function healthy() {
  const reply = await fetch(origin+'/health', {redirect:'error', signal:AbortSignal.timeout(2000)});
  return reply.ok && (await reply.json()).status === 'ok';
}

async function inspectInstance(root, {available=canBind, lease=libraryPid, listener=listenerPid, check=healthy}={}) {
  if (await available()) return {kind:'free'};
  const owner = await listener().catch(() => null);
  const active = lease(root);
  if (!Number.isSafeInteger(owner) || owner < 1 || owner !== active) {
    return {kind:'other',pid:owner || null};
  }
  if (!await check().catch(() => false) || lease(root)!==owner) return {kind:'waiting',pid:owner};
  return {kind:'main',pid:owner};
}

function conflictText(instance) {
  if (instance.kind === 'waiting') return '主工作台正在启动或退出，请稍后再打开。原服务保持不变。';
  const owner = instance.pid ? '（进程 '+instance.pid+'）' : '';
  return '本机 4318 端口'+owner+' 不属于可确认的主库。可能是另一份工作台或其他应用。请先核对占用程序，再打开主工作台。没有停止任何进程或切换资料库。';
}

module.exports = {origin, pages, canBind, libraryPid, listenerPid, healthy, inspectInstance, conflictText};
