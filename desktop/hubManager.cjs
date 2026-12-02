'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_RECENT_LOGS = 250;
const GRACEFUL_STOP_MS = 5000;
const FORCED_STOP_MS = 2500;

function parseHubOutputLine(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Support structured startup events as well as the plain text format below.
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        parsed &&
        parsed.type === 'hub_ready' &&
        typeof parsed.origin === 'string' &&
        typeof parsed.operatorUrl === 'string'
      ) {
        return {
          origin: parsed.origin,
          operatorUrl: parsed.operatorUrl,
          version: typeof parsed.version === 'string' ? parsed.version : undefined,
        };
      }
    } catch {
      // 忽略非 JSON 行
    }
  }

  // 2. 兼容当前 backend/server.mjs 1.0.0 标准文本输出
  const originMatch = trimmed.match(
    /^Our Future Hub ([^\s]+)\s*·\s*(http:\/\/127\.0\.0\.1:\d+)$/,
  );
  const urlMatch = trimmed.match(
    /^(?:控制台启动链接|日常群聊启动链接)\s+(http:\/\/127\.0\.0\.1:\d+\/open\?token=[A-Za-z0-9_-]+(?:&\S+)?)$/,
  );

  if (originMatch || urlMatch) {
    return {
      version: originMatch ? originMatch[1] : undefined,
      origin: originMatch ? originMatch[2] : undefined,
      operatorUrl: urlMatch ? urlMatch[1] : undefined,
    };
  }
  return null;
}

function validateReadyUrls(origin, operatorUrl) {
  try {
    const host = new URL(origin);
    const launch = new URL(operatorUrl);
    const token = launch.searchParams.get('token');
    if (
      host.protocol !== 'http:' || host.hostname !== '127.0.0.1' ||
      origin !== host.origin || launch.origin !== origin ||
      launch.pathname !== '/open' || launch.username || launch.password || launch.hash ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(token ?? '')
    ) return null;
    return token;
  } catch {
    return null;
  }
}

function redactOperatorUrl(text) {
  return text.replace(/([?&]token=)[A-Za-z0-9_-]+/g, '$1[redacted]');
}

function waitForClose(closed, timeoutMs) {
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  return Promise.race([closed.then(() => true), deadline])
    .finally(() => clearTimeout(timer));
}

/**
 * 托管本机 Node 24 子进程运行 backend/server.mjs：
 * - 完全隔离 Node 24 内置 node:sqlite，避免与 Electron 内置 Node ABI 冲突
 * - 自动读取动态空闲端口与操作者启动链接
 * - 退出时尝试优雅关闭并兜底回收进程，防止残留锁死 hub_lease
 */
function resolveHubPort({ requestedPort, environmentPort, live, dev, smokeTest, dbPath } = {}) {
  if (requestedPort !== undefined) return requestedPort;
  if (environmentPort) return environmentPort;
  // The native DeepSeek dispatch bridge accepts the formal Hub's fixed loopback origin.
  return live || dev || smokeTest || dbPath ? '0' : '4318';
}

class HubManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.repoRoot = path.resolve(options.repoRoot || path.join(__dirname, '..'));
    this.serverPath = path.join(this.repoRoot, 'backend', 'server.mjs');
    this.nodeExecutable =
      options.nodeExecutable || process.env.OUR_FUTURE_NODE || 'node';
    this.live = Boolean(options.live);
    this.port = options.port !== undefined ? String(options.port) : '0';
    this.dbPath = options.dbPath ? path.resolve(options.dbPath) : undefined;
    this.logDir = path.resolve(
      options.logDir || path.join(this.repoRoot, 'desktop', 'logs'),
    );
    this.logFile = path.join(this.logDir, 'hub.log');

    this.child = null;
    this.status = 'stopped';
    this.origin = null;
    this.operatorUrl = null;
    this.operatorToken = null;
    this.hubVersion = null;
    this.lastError = null;
    this.recentLogs = [];
    this.childClosed = null;
    this.cancelStart = null;
    this.startPromise = null;
    this.stopPromise = null;
  }

  getInfo() {
    return {
      status: this.status,
      origin: this.origin,
      operatorUrl: this.operatorUrl,
      hubVersion: this.hubVersion,
      live: this.live,
      dbPath:
        this.dbPath ||
        path.join(
          this.repoRoot,
          'backend',
          'data',
          'hub.sqlite',
        ),
      logDir: this.logDir,
      logFile: this.logFile,
      lastError: this.lastError,
      pid: this.child?.pid ?? null,
    };
  }

  getRecentLogs() {
    return [...this.recentLogs];
  }

  appendLog(streamName, line) {
    if (!line) return;
    const formatted = `[${new Date().toISOString()}] [${streamName}] ${redactOperatorUrl(line)}`;
    this.recentLogs.push(formatted);
    if (this.recentLogs.length > MAX_RECENT_LOGS) this.recentLogs.shift();
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      fs.appendFileSync(this.logFile, `${formatted}\n`, 'utf8');
    } catch {
      // 日志目录不可写时不阻断主流程
    }
  }

  setStatus(nextStatus, errorMessage = null) {
    this.status = nextStatus;
    this.lastError = errorMessage;
    this.emit('status', this.getInfo());
  }

  async start(timeoutMs = 15000) {
    if (this.stopPromise) await this.stopPromise;
    if (this.startPromise) {
      return this.startPromise;
    }
    if (this.child && this.status === 'running' && this.operatorUrl) {
      return this.getInfo();
    }

    if (this.child) throw new Error('原 Hub 进程仍在退出，请稍后重试。');
    this.startPromise = this._spawnAndWait(timeoutMs).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async _spawnAndWait(timeoutMs) {
    if (!fs.existsSync(this.serverPath)) {
      const msg = `未找到后端入口文件：${this.serverPath}`;
      this.setStatus('error', msg);
      throw new Error(msg);
    }

    this.origin = null;
    this.operatorUrl = null;
    this.operatorToken = null;
    this.hubVersion = null;
    this.setStatus('starting', null);

    const args = [this.serverPath];
    if (this.live) args.push('--live');

    const env = {
      ...process.env,
      OUR_FUTURE_PORT: this.port,
    };
    if (this.dbPath) {
      env.OUR_FUTURE_DB = this.dbPath;
    }

    this.appendLog(
      'desktop',
      `Starting Hub: ${this.nodeExecutable} ${args.join(' ')} (port=${this.port})`,
    );

    const child = spawn(this.nodeExecutable, args, {
      cwd: this.repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.childClosed = new Promise(resolve => child.once('close', resolve));

    const bootErrors = [];
    let pendingOrigin;
    let pendingOperatorUrl;
    let pendingVersion;

    return await new Promise((resolve, reject) => {
      let settled = false;
      const finishError = (message, cancelled = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancelStart = null;
        if (!cancelled) this.setStatus('error', message);
        reject(new Error(message));
      };
      const finishReady = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancelStart = null;
        this.setStatus('running', null);
        resolve(this.getInfo());
      };

      const timer = setTimeout(() => {
        finishError(
          `等待本机 Hub 启动超时（${Math.round(timeoutMs / 1000)}s）。请查看日志：${this.logFile}`,
        );
        void this.stop().catch(error => this.appendLog('desktop', error.message));
      }, timeoutMs);
      this.cancelStart = () => finishError('本机 Hub 启动已取消。', true);

      const inspectLine = (line) => {
        if (settled) return;
        const parsed = parseHubOutputLine(line);
        if (!parsed) return;
        if (parsed.version) pendingVersion = parsed.version;
        if (parsed.origin) pendingOrigin = parsed.origin;
        if (parsed.operatorUrl) pendingOperatorUrl = parsed.operatorUrl;
        const token = validateReadyUrls(pendingOrigin, pendingOperatorUrl);
        if (!token) return;
        this.origin = pendingOrigin;
        this.operatorUrl = pendingOperatorUrl;
        this.operatorToken = token;
        this.hubVersion = pendingVersion;
        finishReady();
      };

      const logStream = (stream, name, onLine) => {
        let remainder = '';
        const write = (rawLine) => {
          const line = rawLine.replace(/\r$/, '');
          this.appendLog(name, line);
          onLine(line);
        };
        stream.setEncoding('utf8');
        stream.on('data', text => {
          const lines = (remainder + text).split('\n');
          remainder = lines.pop();
          for (const line of lines) write(line);
        });
        stream.on('end', () => {
          if (remainder) write(remainder);
        });
      };

      logStream(child.stdout, 'hub:out', inspectLine);
      logStream(child.stderr, 'hub:err', line => {
        if (!settled && line) {
          bootErrors.push(redactOperatorUrl(line));
          if (bootErrors.length > MAX_RECENT_LOGS) bootErrors.shift();
        }
      });

      child.on('error', (error) => {
        if (settled) {
          this.appendLog('desktop', error.message);
          return;
        }
        const message =
          error.code === 'ENOENT'
            ? `未找到 Node 运行时（${this.nodeExecutable}），请确认已安装 Node 24 并加入 PATH，或设置环境变量 OUR_FUTURE_NODE。`
            : `启动本机 Hub 失败：${error.message}`;
        finishError(message);
      });

      child.once('close', (code, signal) => {
        this.appendLog(
          'desktop',
          `Hub process exited (code=${code}, signal=${signal || 'none'})`,
        );
        if (this.child === child) {
          this.child = null;
          this.childClosed = null;
        }
        if (!settled) {
          let detail = bootErrors.join('\n').trim();
          if (/HUB_ALREADY_RUNNING|已有 Hub 实例在运行/.test(detail)) {
            detail =
              '当前数据库已被另一个运行中的 Hub 实例占用，请先关闭旧的终端 Hub 窗口后点「重试启动」。';
          } else if (!detail) {
            detail = `本机 Hub 提前退出（退出码 ${code ?? 'unknown'}）。`;
          }
          finishError(detail);
          return;
        }
        if (this.status === 'running' && !this.stopPromise) {
          this.clearConnection();
          this.setStatus(
            'error',
            `本机 Hub 意外退出（退出码 ${code ?? 'unknown'}），可在托盘菜单点击「重启本机 Hub」。`,
          );
        }
      });
    });
  }

  async stop() {
    if (!this.stopPromise) {
      this.stopPromise = this._stopChild().finally(() => {
        this.stopPromise = null;
      });
    }
    return this.stopPromise;
  }

  clearConnection() {
    this.origin = null;
    this.operatorUrl = null;
    this.operatorToken = null;
    this.hubVersion = null;
  }

  async _stopChild() {
    const child = this.child;
    const closed = this.childClosed;
    const origin = this.origin;
    const token = this.operatorToken;
    this.cancelStart?.();
    this.clearConnection();
    if (!child) {
      this.setStatus('stopped', null);
      return;
    }

    let accepted = false;
    if (origin && token) {
      try {
        const response = await fetch(`${origin}/api/v1/system/shutdown`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: '{}',
          redirect: 'error',
          signal: AbortSignal.timeout(2000),
        });
        accepted = response.status === 202;
        await response.body?.cancel();
      } catch {
        // 旧版 Hub 或连接已断开时，使用子进程退出路径
      }
    }

    let exited = accepted && await waitForClose(closed, GRACEFUL_STOP_MS);
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (exited) break;
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill(signal);
      exited = await waitForClose(closed, FORCED_STOP_MS);
    }
    if (!exited) {
      const message = '无法确认原 Hub 进程已退出。请查看日志。';
      this.setStatus('error', message);
      throw new Error(message);
    }
    this.setStatus('stopped', null);
  }

  async restart() {
    await this.stop();
    return await this.start();
  }
}

module.exports = {
  HubManager,
  parseHubOutputLine,
  redactOperatorUrl,
  resolveHubPort,
};
