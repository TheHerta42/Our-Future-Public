'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  shell,
  Tray,
} = require('electron');
const { HubManager, redactOperatorUrl, resolveHubPort } = require('./hubManager.cjs');
const { buildBrandPngBuffer } = require('./trayIcon.cjs');
const { loadWindowState, saveWindowState } = require('./windowState.cjs');
const { rendererMessage } = require('./rendererRuntime.cjs');

const APP_USER_MODEL_ID = 'com.ourfuture.public.desktop';
const REPO_ROOT = path.resolve(__dirname, '..');

function parseDevUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.username || url.password) {
    throw new Error('桌面调试地址必须为本机 HTTP 或 HTTPS 地址。');
  }
  return url;
}

function parseCliFlags(argv) {
  const args = argv.slice(1);
  const readValue = (prefix) => {
    const found = args.find((a) => a.startsWith(`${prefix}=`));
    return found ? found.slice(prefix.length + 1) : undefined;
  };
  const options = {
    demo: args.includes('--demo'),
    live: args.includes('--live'),
    dev: args.includes('--dev'),
    smokeTest: args.includes('--smoke-test'),
    dbPath: readValue('--db') ?? process.env.OUR_FUTURE_DB,
    devUrl: readValue('--dev-url') ?? 'http://127.0.0.1:5179',
  };
  return { ...options, port: resolveHubPort({ ...options, requestedPort: readValue('--port'),
    environmentPort: process.env.OUR_FUTURE_PORT }) };
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function buildSplashDataUrl({ title, detail, isError = false, logs = '' }) {
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" />
<title>Our Future</title>
<style>
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; font-family: 'Microsoft YaHei UI', 'Segoe UI', sans-serif; background: #12151e; color: #f3f1eb; }
  body { display: grid; place-items: center; padding: 24px; }
  .card { width: min(560px, 100%); background: #1a1f2c; border: 1px solid rgba(255,255,255,0.16); padding: 24px; }
  .brand { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; font-size: 12px; font-weight: 800; letter-spacing: 0.14em; }
  .sq { width: 8px; height: 8px; display: inline-block; }
  .s1 { background: #4c7bf4; } .s2 { background: #f0732a; } .s3 { background: #17b8a3; }
  h1 { margin: 0 0 8px; font-size: 18px; color: ${isError ? '#ff9f9f' : '#ffffff'}; }
  p { margin: 0; font-size: 13.5px; line-height: 1.6; color: #c7cedd; white-space: pre-wrap; }
  pre { margin: 14px 0 0; padding: 10px; max-height: 180px; overflow: auto; background: #0d1017; border: 1px solid rgba(255,255,255,0.1); font-family: Consolas, monospace; font-size: 11.5px; color: #9ea8bd; }
  .actions { margin-top: 16px; display: flex; gap: 8px; }
  button { padding: 7px 14px; border: 1px solid rgba(255,255,255,0.22); background: #263047; color: #ffffff; font-weight: 700; cursor: pointer; }
  button:hover { background: #32405e; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand">
      <span class="sq s1"></span><span class="sq s2"></span><span class="sq s3"></span>
      <span>OUR FUTURE DESKTOP</span>
    </div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(detail)}</p>
    ${logs ? `<pre>${escapeHtml(logs)}</pre>` : ''}
    ${
      isError
        ? `<div class="actions">
            <button onclick="window.ourFutureDesktop && window.ourFutureDesktop.restartHub()">重试启动本机 Hub</button>
            <button onclick="window.ourFutureDesktop && window.ourFutureDesktop.openLogsFolder()">打开日志目录</button>
          </div>`
        : ''
    }
  </div>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

const flags = parseCliFlags(process.argv);
const devUrl = flags.dev ? parseDevUrl(flags.devUrl) : null;
const roleEdition = !flags.demo && !flags.live && !flags.dev && !flags.smokeTest && !flags.dbPath;

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

// 单实例锁：重复双击图标时唤醒托盘里的已有窗口，绝不重复抢占 SQLite 锁
const hasSingleLock = flags.smokeTest ? true : app.requestSingleInstanceLock();
if (!hasSingleLock) {
  if (roleEdition) dialog.showErrorBox('工作台已在运行',
    '已唤起现有窗口。如果是旧版，请先右击系统托盘里的工作台图标退出，再启动公开版。');
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let tray = null;
let hubManager = null;
let isQuitting = false;
let quitAfterCleanup = false;
let hasShownTrayHint = false;
let activeDialogInFlight = false;
let windowStateFile = '';
let brandIcon = null;
let errorSplashUrl = null;
let hubUiPromise = null;
let launchFailure = null;

app.on('render-process-gone', (_event, contents, details) => {
  if (isQuitting || !mainWindow || mainWindow.isDestroyed() || contents !== mainWindow.webContents) return;
  launchFailure = rendererMessage(details);
});

function isTrustedOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return false;
    return parsed.origin === hubManager?.origin || parsed.origin === devUrl?.origin;
  } catch {
    return false;
  }
}

function isSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function openExternalUrl(rawUrl) {
  if (isSafeExternalUrl(rawUrl)) {
    void shell.openExternal(rawUrl).catch(error => {
      hubManager?.appendLog('desktop', `无法打开系统浏览器：${error.message}`);
    });
  }
}

function resolveLocalDirectory(rawPath) {
  if (typeof rawPath !== 'string') return null;
  const input = rawPath.trim();
  if (!path.isAbsolute(input)) return null;
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/.test(input)) return null;
  return path.resolve(input);
}

async function existingLocalDirectory(absolutePath) {
  try {
    const directory = resolveLocalDirectory(await fs.promises.realpath(absolutePath));
    return directory && (await fs.promises.stat(directory)).isDirectory() ? directory : null;
  } catch {
    return null;
  }
}

function showAndFocusWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function persistCurrentWindowBounds() {
  if (!mainWindow || mainWindow.isDestroyed() || !windowStateFile) return;
  const isMaximized = mainWindow.isMaximized();
  const bounds = isMaximized
    ? mainWindow.getNormalBounds()
    : mainWindow.getBounds();
  saveWindowState(windowStateFile, { ...bounds, isMaximized });
}

function updateTrayMenu() {
  if (!tray || tray.isDestroyed()) return;
  const info = hubManager?.getInfo();
  const statusMap = {
    starting: '启动中…',
    running: `运行中 (${info?.origin || '127.0.0.1'})`,
    stopped: '已停止',
    error: '异常，请重启',
  };
  const statusLabel = statusMap[info?.status || 'stopped'] || '未知';
  tray.setToolTip(`${roleEdition ? '工作台 · 公开版' : 'Our Future'} · 本机 Hub ${statusLabel}`);

  const menu = Menu.buildFromTemplate([
    {
      label: '打开 Our Future 控制台',
      click: () => showAndFocusWindow(),
    },
    {
      label: `Hub 状态：${statusLabel}`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: '重启本机 Hub',
      click: () => {
        void restartHubAndReload();
      },
    },
    {
      label: '打开日志目录',
      click: () => {
        if (info?.logDir) {
          fs.mkdirSync(info.logDir, { recursive: true });
          void shell.openPath(info.logDir);
        }
      },
    },
    // TomatoDesk operator link
    {
      label: '复制番茄工作台连接链接',
      enabled: Boolean(info?.operatorUrl),
      click: () => {
        const url = hubManager?.getInfo().operatorUrl;
        if (url) require('electron').clipboard.writeText(url);
      },
    },
    {
      label: '在系统浏览器中打开（备用）',
      enabled: Boolean(info?.operatorUrl),
      click: () => {
        openExternalUrl(hubManager?.operatorUrl);
      },
    },
    { type: 'separator' },
    {
      label: '退出 Our Future（同时关闭 Hub）',
      click: () => {
        void shutdownAndQuit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  if (tray && !tray.isDestroyed()) return;
  tray = new Tray(brandIcon);
  tray.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isVisible() && mainWindow.isFocused()) {
      mainWindow.hide();
    } else {
      showAndFocusWindow();
    }
  });
  tray.on('double-click', () => showAndFocusWindow());
  updateTrayMenu();
}

function createMainWindow() {
  const displays = screen.getAllDisplays();
  const initial = loadWindowState(windowStateFile, displays);

  mainWindow = new BrowserWindow({
    width: initial.width,
    height: initial.height,
    x: initial.x,
    y: initial.y,
    minWidth: 760,
    minHeight: 560,
    title: roleEdition ? '工作台 · 公开版' : 'Our Future · 助手协作控制台',
    icon: brandIcon,
    backgroundColor: '#12151e',
    show: !flags.smokeTest,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // 托盘隐藏期间仍需处理事项实时流和桌面通知。
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  if (roleEdition) mainWindow.on('page-title-updated', event => event.preventDefault());
  if (initial.isMaximized && !flags.smokeTest) {
    mainWindow.maximize();
  }

  // 安全拦截：外部链接由系统默认浏览器打开，禁止在应用窗口内跳转不受信任域名
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedOrigin(targetUrl)) {
      event.preventDefault();
      openExternalUrl(targetUrl);
    }
  });
  mainWindow.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isTrustedOrigin(targetUrl)) event.preventDefault();
  });

  let saveTimer = null;
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      persistCurrentWindowBounds();
    }, 300);
  };
  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);
  mainWindow.on('maximize', scheduleSave);
  mainWindow.on('unmaximize', scheduleSave);

  // 关闭按钮默认最小化到托盘，保持本机 Hub 与助手在后台继续运行
  mainWindow.on('close', (event) => {
    persistCurrentWindowBounds();
    if (isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
    if (!hasShownTrayHint && Notification.isSupported()) {
      hasShownTrayHint = true;
      const hint = new Notification({
        title: 'Our Future 仍在后台运行',
        body: '窗口已收至右下角系统托盘，助手和本机 Hub 会继续工作。单击托盘图标可随时恢复，右键可彻底退出。',
        icon: brandIcon,
      });
      hint.on('click', () => showAndFocusWindow());
      hint.show();
    }
  });

  return mainWindow;
}

async function startHubAndLoadUi(restart = false) {
  try {
    launchFailure = null;
    errorSplashUrl = null;
    await mainWindow.loadURL(
      buildSplashDataUrl({
        title: '正在启动 Our Future 本机 Hub…',
        detail: '正在通过本机 Node 24 拉起数据服务并自动建立操作者安全会话，请稍候。',
      }),
    );
    if (restart) await hubManager.stop();
    if (isQuitting) return { ok: false, error: '应用正在退出。' };
    const info = await hubManager.start();
    if (isQuitting) return { ok: false, error: '应用正在退出。' };
    await mainWindow.loadURL(devUrl?.href ?? info.operatorUrl);
    hubManager.appendLog('desktop', `工作台页面已载入（${devUrl?.origin ?? info.origin}）。`);
    return { ok: true, hubOrigin: info.origin };
  } catch (error) {
    if (!launchFailure && error.code === 'ERR_FAILED') {
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    const message = launchFailure || redactOperatorUrl(error instanceof Error ? error.message : String(error));
    hubManager.appendLog('desktop', `工作台启动未完成：${message}`);
    if (launchFailure) {
      // A dead renderer cannot present the HTML error page. Never leave its
      // Hub holding the port while the operator opens the browser launcher.
      await hubManager.stop().catch(problem => hubManager.appendLog('desktop', problem.message));
      if (!flags.smokeTest && !isQuitting) {
        dialog.showErrorBox('工作台桌面窗口未能启动',
          message + '\n请双击 Start-Our-Future.cmd 改用网页工作台。');
        await shutdownAndQuit();
      }
      return { ok: false, error: message };
    }
    const tailLogs = hubManager.getRecentLogs().slice(-14).join('\n');
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
      errorSplashUrl = buildSplashDataUrl({
        title: '本机 Hub 启动遇到问题',
        detail: message,
        isError: true,
        logs: tailLogs,
      });
      await mainWindow.loadURL(errorSplashUrl).catch(error => {
        hubManager.appendLog('desktop', `无法显示启动错误页：${error.message}`);
      });
    }
    return { ok: false, error: message };
  }
}

function loadHubUi(restart = false) {
  if (isQuitting || !hubManager || !mainWindow || mainWindow.isDestroyed()) {
    return Promise.resolve({ ok: false, error: '当前无法加载本机 Hub。' });
  }
  if (!hubUiPromise) {
    hubUiPromise = startHubAndLoadUi(restart).finally(() => {
      hubUiPromise = null;
    });
  }
  return hubUiPromise;
}

function restartHubAndReload() {
  return loadHubUi(true);
}

async function shutdownAndQuit() {
  if (isQuitting) return;
  isQuitting = true;
  persistCurrentWindowBounds();
  try {
    await hubManager?.stop();
  } catch (error) {
    hubManager?.appendLog('desktop', error.message);
  }
  if (tray && !tray.isDestroyed()) {
    tray.destroy();
  }
  quitAfterCleanup = true;
  if (flags.smokeTest) app.exit(process.exitCode || 0);
  else app.quit();
}

function registerIpcHandlers() {
  const ensureTrusted = (event, allowErrorSplash = false) => {
    const frame = event.senderFrame;
    if (isQuitting || !mainWindow || mainWindow.isDestroyed() ||
        event.sender !== mainWindow.webContents || !frame || frame !== event.sender.mainFrame) {
      throw new Error('已拒绝来自非受信任页面的桌面端 IPC 调用。');
    }
    if (isTrustedOrigin(frame.url) || (allowErrorSplash && errorSplashUrl === frame.url)) return;
    throw new Error('已拒绝来自非受信任页面的桌面端 IPC 调用。');
  };

  ipcMain.handle('desktop:get-status', (event) => {
    ensureTrusted(event);
    const info = hubManager?.getInfo() || {};
    return {
      appVersion: app.getVersion(),
      hubOrigin: info.origin || null,
      hubStatus: info.status || 'stopped',
      hubVersion: info.hubVersion || null,
      hubMode: flags.demo ? 'demo' : 'hub',
      dbPath: info.dbPath || null,
      logDir: info.logDir || null,
      lastError: info.lastError || null,
    };
  });

  ipcMain.handle('desktop:pick-directory', async (event, initialPath) => {
    ensureTrusted(event);
    if (activeDialogInFlight) {
      return { cancelled: true };
    }
    activeDialogInFlight = true;
    try {
      const initialDirectory = resolveLocalDirectory(initialPath);
      const defaultPath = (initialDirectory && await existingLocalDirectory(initialDirectory)) || REPO_ROOT;

      const result = await dialog.showOpenDialog(mainWindow || undefined, {
        title: '选择项目本地文件夹',
        defaultPath,
        buttonLabel: '选择此文件夹',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { cancelled: true };
      }
      return { cancelled: false, path: result.filePaths[0] };
    } finally {
      activeDialogInFlight = false;
    }
  });

  ipcMain.handle('desktop:open-path', async (event, targetPath) => {
    ensureTrusted(event);
    if (typeof targetPath !== 'string' || !targetPath.trim()) {
      return { ok: false, error: '目录路径为空。' };
    }
    const resolved = resolveLocalDirectory(targetPath);
    if (!resolved) {
      return { ok: false, error: '仅允许打开绝对本地目录路径。' };
    }
    const directory = await existingLocalDirectory(resolved);
    if (!directory) return { ok: false, error: `无法打开本地文件夹：${resolved}` };
    const error = await shell.openPath(directory);
    return error ? { ok: false, error } : { ok: true };
  });

  ipcMain.handle('desktop:notify', (event, payload) => {
    ensureTrusted(event);
    if (!Notification.isSupported() || !payload || typeof payload !== 'object') {
      return { shown: false };
    }
    const title = String(payload.title || 'Our Future').slice(0, 80);
    const body = String(payload.body || '').slice(0, 240);
    if (!body) return { shown: false };

    const notice = new Notification({
      title,
      body,
      icon: brandIcon,
    });
    notice.on('click', () => {
      showAndFocusWindow();
      if (mainWindow && !mainWindow.isDestroyed() &&
          isTrustedOrigin(mainWindow.webContents.mainFrame.url)) {
        mainWindow.webContents.send('desktop:focus-task', {
          projectId: payload.projectId,
          taskId: payload.taskId,
          openApprovals: payload.openApprovals === true,
        });
      }
    });
    notice.show();
    return { shown: true };
  });

  ipcMain.handle('desktop:restart-hub', async (event) => {
    ensureTrusted(event, true);
    return await restartHubAndReload();
  });

  ipcMain.handle('desktop:open-logs', async (event) => {
    ensureTrusted(event, true);
    const dir = hubManager?.logDir;
    if (!dir) return { ok: false };
    fs.mkdirSync(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return { ok: !err };
  });

  ipcMain.handle('desktop:quit', async (event) => {
    ensureTrusted(event);
    void shutdownAndQuit();
  });
}

app.on('second-instance', () => {
  showAndFocusWindow();
});

app.on('before-quit', (event) => {
  if (quitAfterCleanup) return;
  event.preventDefault();
  void shutdownAndQuit();
});

app.on('window-all-closed', () => {
  // 保留托盘，退出交给 before-quit 统一处理。
});

app.whenReady().then(async () => {
  if (roleEdition) {
    try {
      if (!await require('./publicData.cjs').prepareDesktop(REPO_ROOT, dialog)) return app.exit(0);
    } catch (error) {
      dialog.showErrorBox('公开版数据准备失败', error.message);
      return app.exit(1);
    }
  }
  const userDataDir = app.getPath('userData');
  windowStateFile = path.join(userDataDir, 'window-state.json');
  brandIcon = nativeImage.createFromBuffer(buildBrandPngBuffer(32));

  hubManager = new HubManager({
    repoRoot: REPO_ROOT,
    roleEdition,
    demo: flags.demo,
    live: flags.live,
    port: flags.port,
    dbPath: flags.dbPath ?? (flags.demo ? path.join(userDataDir, 'data', 'demo.sqlite') : undefined),
    localWorkBuddy: !flags.dev && !flags.smokeTest,
    logDir: path.join(userDataDir, 'logs'),
  });
  hubManager.on('status', () => updateTrayMenu());

  registerIpcHandlers();
  createMainWindow();
  if (!flags.smokeTest) {
    createTray();
  }

  const boot = await loadHubUi();

  if (flags.smokeTest) {
    try {
      if (!boot?.ok) {
        console.error('SMOKE_FAIL:', boot?.error || 'Hub boot failed');
        process.exitCode = 1;
      } else {
        const check = await mainWindow.webContents.executeJavaScript(`
          (async () => {
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
              if (document.querySelector('.source-pill-btn.is-hub') && document.querySelector('[data-testid="project-drawer"]')) {
                break;
              }
              await new Promise((r) => setTimeout(r, 80));
            }
            const bridge = window.ourFutureDesktop;
            const status = bridge ? await bridge.getAppStatus() : null;
            return {
              hasBridge: Boolean(bridge && bridge.isDesktop === true),
              hasNodeRequire: typeof window.require !== 'undefined',
              hubStatus: status ? status.hubStatus : null,
              isHubConnected: Boolean(document.querySelector('.source-pill-btn.is-hub')),
              hasSidebar: Boolean(document.querySelector('[data-testid="project-drawer"]')),
              heading: document.querySelector('h1')?.textContent?.trim() || '',
              title: document.title,
              origin: window.location.origin
            };
          })()
        `);
        console.log('SMOKE_RESULT:', JSON.stringify(check));
        if (
          !check.hasBridge ||
          check.hasNodeRequire ||
          check.hubStatus !== 'running' ||
          !check.isHubConnected ||
          !check.hasSidebar
        ) {
          process.exitCode = 1;
        }
      }
    } catch (error) {
      console.error('SMOKE_ERROR:', error);
      process.exitCode = 1;
    } finally {
      await shutdownAndQuit();
    }
  }
});
