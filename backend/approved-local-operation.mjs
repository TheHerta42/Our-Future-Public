import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, relative, isAbsolute, sep } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { HubError } from './store.mjs';
import { normalizeReferencePath, resolveReferencePath } from './task-references.mjs';
import { normalizeTerminalCommand, normalizeBrowserPage, runTerminalCommand, inspectBrowserPage, captureWriteDirectory } from './operator-tools.mjs';
import { previewWorkspacePage } from './workspace-preview.mjs';

function replay(record) {
  if (record.state === 'reserved') {
    throw new HubError(409, 'LOCAL_OPERATION_INTERRUPTED', '上次操作没有返回最终结果。请核查现场后再用新的请求编号。');
  }
  if (record.failure) throw new HubError(record.failure.status, record.failure.code, record.failure.message);
  return record;
}

export function runApprovedLocalOperation(permissions, projectId, member, body, tool, signal) {
  const { store, operations } = permissions;
  const { item, taskId } = permissions.claim(projectId, member, body, tool);
  const { handoffId, claimId, requestId } = body;
  const terminal = tool === 'run_terminal_command';
  const browser = tool === 'inspect_browser_page';
  const external = tool === 'write_external_file';
  let params;
  if (terminal && body.longRunning && body.writeDirectory !== undefined) {
    throw new HubError(400, 'LONG_COMMAND_SCOPE', '长命令只支持当前项目工作区。');
  }
  if (terminal) params = { command: normalizeTerminalCommand(body.command),
    ...(body.longRunning === true && { longRunning: true }),
    ...(body.shell === 'bash' && { shell: 'bash' }),
    ...(body.writeDirectory !== undefined && { writeDirectory: normalizeReferencePath(body.writeDirectory) }) };
  else if (browser) {
    if ((body.path !== undefined) === (body.url !== undefined)) throw new HubError(400, 'INVALID_WORKSPACE_PREVIEW', '请选择项目相对路径或本机服务 URL 中的一项。');
    const pdf = typeof body.path === 'string' && extname(body.path).toLowerCase() === '.pdf';
    if (body.pdfPage !== undefined && (!pdf || !Number.isSafeInteger(body.pdfPage) || body.pdfPage < 1)) {
      throw new HubError(400, 'INVALID_PDF_PREVIEW', '仅项目内的 PDF 可以指定页码，页码从 1 开始。');
    }
    if (pdf && body.steps?.length) throw new HubError(400, 'INVALID_PDF_PREVIEW', 'PDF 预览仅支持按页查看，不能点击或填写。');
    if (body.path !== undefined) {
      const { url, ...preview } = normalizeBrowserPage({ ...body, url: 'http://127.0.0.1/' });
      params = { ...preview, path: body.path, ...(pdf && { pdfPage: body.pdfPage ?? 1 }) };
    } else params = normalizeBrowserPage(body);
  }
  else {
    const { content, baseSha256 } = body;
    if (!external || typeof content !== 'string' || !content.isWellFormed() || content.includes('\0') || Buffer.byteLength(content) > 512 * 1024 ||
        (baseSha256 !== null && !/^[a-f0-9]{64}$/.test(baseSha256))) {
      throw new HubError(400, 'INVALID_EXTERNAL_WRITE', '请选择一个文本文件，并提供完整新内容和原版 SHA-256。新建文件的原版填 null。');
    }
    params = { path: normalizeReferencePath(body.path), content, baseSha256 };
  }
  const action = terminal ? 'terminal_command' : browser ? 'browser_page' : 'external_write';
  const payload = { handoffId, claimId, taskId, params };
  const key = JSON.stringify([projectId, member, requestId]);
  const digest = JSON.stringify(payload);
  const kind = 'local:' + action;
  const running = operations.get(key);
  if (running) {
    if (running.kind !== kind || running.digest !== digest) throw new HubError(409, 'REQUEST_CONFLICT', '该请求编号已用于其他操作。');
    return running.promise;
  }
  // Reserve the key before starting any side effect. A restart must never silently run a command twice.
  const reservation = store.operation(projectId, member, requestId, kind, payload, () => ({ state: 'reserved' }));
  if (reservation.replayed) return replay(reservation);

  function save(result) {
    store.db.prepare('UPDATE operations SET response=? WHERE project_id=? AND actor=? AND request_id=? AND kind=?')
      .run(JSON.stringify(result), projectId, member, requestId, kind);
  }
  function timeline(summary) {
    store.addTimeline({ projectId, taskId, handoffId, sender: member, inputVersion: item.input_version,
      kind: 'message', status: 'tool_operation', summary });
  }
  async function perform() {
    const directory = await permissions.requireDirectory(projectId);
    const policy = permissions.workspacePolicy(projectId, taskId);
    const check = () => {
      if (signal?.aborted) throw new HubError(409, 'LOCAL_OPERATION_CANCELLED', '本次操作已取消。');
      permissions.claim(projectId, member, body, tool);
      permissions.checkDirectory(projectId, directory);
      if (permissions.workspacePolicy(projectId, taskId) !== policy) throw new HubError(409, 'WORKSPACE_POLICY_CHANGED', '操作策略已变更，请按新策略重新请求。');
    };
    check();
    let details;
    let approvedWriteDirectory;
    if (terminal && params.writeDirectory) {
      approvedWriteDirectory = await captureWriteDirectory(params.writeDirectory, {
        ...permissions.localRuntime, directory, protectedPaths: permissions.protectedPaths,
      });
      details = '额外允许本次命令写入此目录及其子目录：' + approvedWriteDirectory.path + '\n完整命令：\n' + params.command;
    }
    if (external) {
      const target = relative(directory, params.path);
      if (!isAbsolute(target) && target !== '..' && !target.startsWith('..' + sep)) {
        throw new HubError(400, 'USE_WORKSPACE_PATCH', '此文件位于工作区内，可直接使用项目补丁。');
      }
      permissions.verifyReference(params.path);
      await resolveReferencePath(dirname(params.path), { kind: 'directory' });
      if (params.baseSha256 !== null) {
        const current = permissions.projectOperations.readProjectFile(dirname(params.path), { path: basename(params.path) });
        if (current.sha256 !== params.baseSha256) throw new HubError(409, 'PROJECT_FILE_CHANGED', '目标文件已变化，请重新读取。');
      }
      details = (params.baseSha256 === null ? '新建 ' : '覆盖 ') + params.path +
        '\n原版 SHA-256 ' + (params.baseSha256 ?? '无') + '\n完整写入内容（JSON 字符串）\n' +
        JSON.stringify(params.content).replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
          c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    }
    // A loopback address can belong to any local service, including another project.
    if (external || approvedWriteDirectory || params.longRunning || (browser && !params.path) || policy === 'ask') {
      details ??= terminal ? params.command : [params.path ?? params.url, ...(params.pdfPage ? ['PDF 第 ' + params.pdfPage + ' 页'] : []), params.width + ' × ' + params.height,
        ...params.steps.map(step => JSON.stringify(step))].join('\n');
      const scope = '工作目录 ' + directory + '\n' + (params.longRunning ? '仅此次命令，最长 10 分钟\n' : '') +
        (terminal && params.shell === 'bash' ? 'Git Bash\n' : '') + details;
      const allowed = await permissions.approvals.requestOperation({ projectId, taskId, member, runId: body.runId,
        action, scope, signal, check });
      if (!allowed) throw new HubError(403, 'LOCAL_OPERATION_NOT_APPROVED', '本次操作未获批准，可能已被拒绝、取消或过期。');
    }
    check();
    const protectedPaths = [...permissions.protectedPaths];
    const databaseDirectory = permissions.localRuntime?.databaseDirectory;
    if (terminal && databaseDirectory && dirname(databaseDirectory) !== databaseDirectory &&
        relative(homedir(), databaseDirectory) !== '' && relative(tmpdir(), databaseDirectory) !== '') {
      const rel = relative(databaseDirectory, directory);
      // An independent Hub data directory covers the database, active WAL and future sidecars with one rule.
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) protectedPaths.push(databaseDirectory);
    }
    const options = { ...permissions.localRuntime, directory, ...params, approvedWriteDirectory, protectedPaths, signal };
    let output;
    if (params.longRunning) {
      const revoked = new AbortController();
      const watch = setInterval(() => {
        try { check(); } catch (error) { revoked.abort(error); }
      }, 1000);
      try {
        output = await runTerminalCommand({ ...options, signal: AbortSignal.any([signal, revoked.signal]) });
      } finally {
        clearInterval(watch);
      }
    } else if (terminal) output = await runTerminalCommand(options);
    else if (browser) output = params.path ? await previewWorkspacePage(options) : await inspectBrowserPage(options);
    else {
      const { files } = permissions.projectOperations.applyPatch(dirname(params.path), { changes: [{
        path: basename(params.path), content: params.content, baseSha256: params.baseSha256,
      }], authorize: check });
      output = { path: params.path, changed: files.length > 0, sha256: files[0]?.sha256 ?? params.baseSha256 };
    }
    check();
    return store.transaction(() => {
      let result = output;
      if (browser) {
        const { png, ...page } = output;
        const ref = store.publishEvidenceInTransaction({ projectId, taskId, inputVersion: item.input_version, id: randomUUID(),
          name: (page.pdfPage ? 'PDF-第' + page.pdfPage + '页-' : '页面截图-') + page.width + 'x' + page.height + '.png',
          mediaType: 'image/png', bytes: png });
        result = { ...page, evidenceId: ref.id, name: ref.name, mimeType: ref.mimeType, sha256: ref.sha256, bytes: png.length, handoffId };
      }
      if (terminal && result.failureCode === 'WORKSPACE_PERMISSION_DENIED') {
        permissions.recordToolBlock(item, member, tool, '工作区终端返回退出码 ' + result.exitCode +
          '。沙箱拒绝了访问。如需向工作区外写入，请由助手重新提交具体文件改动或额外写入目录，工作台将显示审批。');
      } else if (terminal) {
        timeline('工作区终端执行完毕，退出码 ' + result.exitCode + (result.exitCode === 0 ? '' : '。详细输出已返回本次交办。'));
      } else if (browser) {
        timeline(result.pdfPage ? '已渲染 PDF 第 ' + result.pdfPage + ' / ' + result.pdfPages + ' 页，已保存预览 ' + result.name :
          '已保存网页截图 ' + result.name);
      } else timeline('已按本次审批写入工作区外的文件 ' + basename(params.path));
      save(result);
      return result;
    });
  }
  const promise = perform().catch(error => {
    const issue = error?.code === 'WORKSPACE_SANDBOX_ACL_UNAVAILABLE' && !(error instanceof HubError)
      ? new HubError(503, error.code, error.message) : error;
    const failure = { status: issue instanceof HubError ? issue.status : 500,
      code: issue instanceof HubError ? issue.code : 'LOCAL_OPERATION_FAILED', message: String(issue.message ?? issue).slice(0, 1000) };
    store.transaction(() => {
      save({ failure });
      permissions.recordToolBlock(item, member, tool, failure.message);
    });
    throw new HubError(failure.status, failure.code, failure.message);
  }).finally(() => operations.delete(key));
  operations.set(key, { kind, digest, promise });
  return promise;
}
