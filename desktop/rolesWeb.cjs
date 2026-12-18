'use strict';
const { spawn } = require('node:child_process');
const { origin, pages, inspectInstance, conflictText } = require('./mainInstance.cjs');
const { join, resolve } = require('node:path');
const { createInterface } = require('node:readline/promises');
const { HubManager } = require('./hubManager.cjs');
const { prepareDesktop } = require('./publicData.cjs');

function launchBrowser(url) {
  const address = new URL(url);
  const knownPage = Object.values(pages).some(path => url === origin + path);
  if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1' || address.username || address.password ||
      (!knownPage && (address.pathname !== '/open' || !address.searchParams.has('token')))) {
    throw new Error('未获得工作台的本机访问地址。');
  }
  return new Promise((accept, reject) => {
    const helper = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', address.href], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    helper.once('error', reject);
    helper.once('spawn', () => { helper.unref(); accept(); });
  });
}

async function serve({ root, demo = false, data, terminal, open = launchBrowser, chat = false, inspect = inspectInstance }) {
  if (!demo) {
    if (process.env.OUR_FUTURE_DB) throw Error('公开版不支持自定义 OUR_FUTURE_DB 路径。');
    const existing = await inspect(root);
    if (existing.kind === 'main') {
      await open(origin + (chat ? pages.chat : pages.home));
      console.log('已重新打开正在运行的主工作台。');
      return;
    }
    if (existing.kind !== 'free') throw new Error(conflictText(existing));
    await prepareDesktop(root);
  }
  const manager = new HubManager({ repoRoot: root, roleEdition: !demo, demo, localWorkBuddy: !demo,
    dbPath: demo ? join(data, 'demo.sqlite') : undefined, port: demo ? '0' : '4318', logDir: demo ? join(data, 'logs') : require('./publicData.cjs').paths(root).logs });
  const stopped = () => terminal.close();
  terminal.once('SIGINT', stopped);
  try {
    await manager.start();
    const page = new URL(manager.operatorUrl);
    if (chat) page.searchParams.set('view', 'chat');
    await open(page.href);
    console.log('工作台已启动。请保持此窗口开启，输入 R 可再次打开。');
    const closed = new Promise(accept => terminal.once('close', accept));
    manager.on('status', info => { if (info.status === 'error') stopped(); });
    for (;;) {
      const answer = await Promise.race([closed, terminal.question('按回车停止工作台并退出。\n')]);
      if (!answer || answer.trim().toLowerCase() !== 'r') break;
      await open(page.href);
    }
  } finally {
    terminal.off('SIGINT', stopped);
    await manager.stop();
  }
}

if (require.main === module) {
  const root = resolve(__dirname, '..');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  serve({ root, terminal, chat: process.argv.includes('--chat'), demo: process.argv.includes('--demo'), data: require('./publicData.cjs').paths(root).folder })
    .catch(error => { console.error(error.message); process.exitCode = 1; })
    .finally(() => terminal.close());
}
module.exports = { serve, launchBrowser };
