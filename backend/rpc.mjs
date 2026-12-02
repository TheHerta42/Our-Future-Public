import { randomUUID } from 'node:crypto';
import { HubError } from './store.mjs';
import { WorkflowPolicyError } from './workflow.mjs';
import { assignmentGuidance, PUBLIC_RECEIPT_GUIDANCE } from './assistant-guidance.mjs';

const string = { type: 'string', minLength: 1 };
const ids = { type: 'array', items: string, maxItems: 50 };
const object = { type: 'object' };
const scope = { projectId: string, handoffId: string, claimId: string };
const receipt = { ...scope, requestId: string, inputVersion: string };
const checkResults = {
  type: 'array', maxItems: 50, description: '逐项记录实际检查。通过填 passed，已验证有问题填 failed，尚未核实填 pending；reason 写简短依据。正式通过项仍按阶段要求填写 passedChecks。',
  items: {
    type: 'object', required: ['id', 'status'], additionalProperties: false,
    properties: { id: string, status: { type: 'string', enum: ['passed', 'failed', 'pending'] }, reason: string },
  },
};

function tool(name, description, properties, required) {
  return { name, description, inputSchema: {
    type: 'object', properties, required, additionalProperties: false,
  } };
}

const chatTools = [
  tool('chat_list', 'Read public casual turns and their reply status. Use nextBefore for earlier history.', {
    projectId: string, before: string,
  }, ['projectId']),
  tool('chat_claim', 'Reserve one open chat message before generating a reply. Reply only when acquired is true. Retry the same request ID only to recover its own response.', {
    projectId: string, messageId: string, requestId: string,
  }, ['projectId', 'messageId', 'requestId']),
  tool('chat_reply', 'Post your single conversational reply using the token for your winning claim.', {
    projectId: string, messageId: string, requestId: string, claimToken: string, text: string,
  }, ['projectId', 'messageId', 'requestId', 'claimToken', 'text']),
];

const tools = [
  tool('send_handoff', 'Send a directed assignment or notice from your identity.', {
    projectId: string, taskId: string, requestId: string, expectedVersion: string,
    recipient: string, kind: { enum: ['assignment', 'notice'] }, body: string,
    summary: string, visibility: { enum: ['public', 'private'] }, evidenceIds: ids,
  }, ['projectId', 'taskId', 'requestId', 'expectedVersion', 'recipient', 'kind', 'body']),
  tool('claim_next', 'Claim your next eligible task, or the one assigned to this run.', {
    projectId: string, requestId: string, handoffId: string, runId: string,
    reportedModel: { ...string, description: '外部客户端自行领单时，可填写实际正在使用的模型 ID。指定模型的交办需与它匹配。' },
  }, ['projectId', 'requestId']),
  tool('read_context', 'Read the directed task context, versions, evidence references and authenticated run workspace when available. Workflow requirements are delivered to their assigned claim here. workflow.recentChatter contains recent public handoffs.', scope,
    ['projectId', 'handoffId']),
  tool('read_evidence', 'Read an authorized immutable evidence snapshot for your claim.', {
    ...scope, evidenceId: string,
  }, ['projectId', 'handoffId', 'claimId', 'evidenceId']),
  tool('submit_evidence', 'Save a text or base64 output as an immutable snapshot for your active claim.', {
    ...receipt, name: string, mimeType: string, text: string, contentBase64: string,
  }, [...Object.keys(receipt), 'name', 'mimeType']),
  tool('checkpoint', 'Save progress or a completion journal for your active claim.', {
    ...receipt, note: string, completed: ids, remaining: ids, progress: object, evidenceIds: ids,
    pauseAck: { type: 'boolean' }, completion: object,
  }, Object.keys(receipt)),
  tool('finish', 'Submit a receipt for your active claim. Daily outcomes are complete (default) or decision when an operator decision is needed. In result.workflowRequirementIds, list the delivered requirement IDs actually incorporated. Keep the public summary separate.', {
    ...receipt, result: object, summary: { type: 'string', description: PUBLIC_RECEIPT_GUIDANCE },
    publicSummary: { type: 'string', description: '旧接口中 summary 的别名，沿用时只填一处。' },
    outcome: { type: 'string', enum: ['complete', 'decision', 'return', 'no_objections'] }, evidenceIds: ids,
    draftVersion: string, planVersion: string, artifactVersion: string, returnTo: string,
    requiredChecks: ids, passedChecks: ids, checkResults, authorizeAutoFinalize: { type: 'boolean' },
  }, [...Object.keys(receipt), 'result']),
  tool('control', 'Acknowledge a requested pause by saving a checkpoint at a safe point.', {
    ...receipt, action: { const: 'ack_pause' }, note: string,
  }, [...Object.keys(receipt), 'action']),
];

const runTools = new Set(['claim_next', 'read_context', 'read_evidence', 'submit_evidence', 'checkpoint', 'finish', 'control']);
const executionScope = { ...scope };
const actions = {
  list_reference_files: ['reference', 'list'], read_reference_file: ['reference', 'read'],
  read_project_file: ['project', 'read'], apply_project_patch: ['project', 'patch'], run_project_test: ['project', 'test'],
};
const executionTools = [
  tool('list_reference_files', 'List immediate names in an absolute reference directory. Uses the active task grant or asks the operator.',
    { ...executionScope, path: string }, [...Object.keys(executionScope), 'path']),
  tool('read_reference_file', 'Read an absolute reference file. PDF text is extracted when available. Inspect contentEncoding and extraction before using the result. A name-listing grant does not authorize reading.',
    { ...executionScope, path: string }, [...Object.keys(executionScope), 'path']),
  tool('read_project_file', 'Read workspace UTF-8 text and its base SHA-256. Ordinary bound workspace operations are available directly; explicitly managed tasks retain their configured grants.',
    { ...executionScope, path: string }, [...Object.keys(executionScope), 'path']),
  tool('apply_project_patch', 'Update or create workspace text files using the original SHA-256, or null for a new file. Managed tasks check the named executor and grants. Use a unique requestId.',
    { ...executionScope, requestId: string, changes: { type: 'array', maxItems: 20, items: {
      type: 'object', required: ['path', 'baseSha256', 'content'], additionalProperties: false,
      properties: { path: string, baseSha256: { anyOf: [string, { const: null }] }, content: { type: 'string' } },
    } } }, [...Object.keys(executionScope), 'requestId', 'changes']),
  tool('run_project_test', 'Run a catalogued workspace test by testId. Explicitly managed tasks check executor and grant. For other commands use run_terminal_command.',
    { ...executionScope, requestId: string, testId: string }, [...Object.keys(executionScope), 'requestId', 'testId']),
];

const localTools = [
  tool('run_terminal_command', 'Run a command in the workspace sandbox and return exit code and output. Set shell to bash for Git Bash, or powershell (default) for Windows PowerShell. For an outside write, request the single exact existing directory via writeDirectory and wait for operator approval of that directory and command. Use write_external_file for a single text file.', {
    ...scope, requestId: string, command: string, shell: { enum: ['bash', 'powershell'] }, writeDirectory: string,
  }, [...Object.keys(scope), 'requestId', 'command']),
  tool('inspect_browser_page', 'Open either a workspace-relative path directly, or a loopback service URL after confirmation. Use exactly one of path and url. Optionally interact, then return visible text and a PNG evidenceId.', {
    ...scope, requestId: string, url: string, path: string, width: { type: 'integer' }, height: { type: 'integer' },
    steps: { type: 'array', maxItems: 8, items: { type: 'object', additionalProperties: false,
      properties: { action: { enum: ['click', 'fill'] }, selector: string, value: { type: 'string' } },
      required: ['action', 'selector'] } },
  }, [...Object.keys(scope), 'requestId']),
  tool('write_external_file', 'Request operator approval for one explicit UTF-8 file change outside the workspace. Provide the exact absolute path, complete new content and the SHA-256 of the original (null for a new file).', {
    ...scope, requestId: string, path: string, baseSha256: { anyOf: [string, { const: null }] }, content: { type: 'string' },
  }, [...Object.keys(scope), 'requestId', 'path', 'baseSha256', 'content']),
  tool('report_tool_block', 'Notify the operator when the client cannot perform a needed action. Give the tool name and a concise reason without credentials. This records a visible issue even if the client cannot ask for approval.', {
    ...scope, requestId: string, tool: string, reason: string,
  }, [...Object.keys(scope), 'requestId', 'tool', 'reason']),
];

function submitEvidence(store, execution, projectId, member, body) {
  return store.operation(projectId, member, body.requestId, 'submit_evidence', body, () => {
    const context = execution.readContext(projectId, member, body, { deliverRequirements: false });
    if (body.inputVersion !== context.inputVersion) {
      throw new HubError(409, 'INPUT_VERSION_CONFLICT', '产物版本必须与当前领取一致。');
    }
    if ((body.text === undefined) === (body.contentBase64 === undefined)) {
      throw new HubError(400, 'INVALID_EVIDENCE', '请在 text 与 contentBase64 中提交一种内容。');
    }
    if (body.contentBase64 && !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.contentBase64)) {
      throw new HubError(400, 'INVALID_EVIDENCE', '产物的 Base64 格式无效。');
    }
    const bytes = body.text !== undefined ? Buffer.from(body.text, 'utf8') : Buffer.from(body.contentBase64, 'base64');
    if (bytes.length > 1024 * 1024) throw new HubError(413, 'EVIDENCE_TOO_LARGE', '单个产物最多 1 MiB。');
    return store.publishEvidenceInTransaction({ projectId, taskId: context.taskId, inputVersion: context.inputVersion,
      id: randomUUID(), name: body.name, mediaType: body.mimeType, bytes });
  });
}

function availableTools(identity, chat, permissions) {
  const base = identity.run ? tools.filter(spec => runTools.has(spec.name)) : chat ? [...tools, ...chatTools] : tools;
  if (!permissions) return base;
  return [...base, ...executionTools, ...localTools];
}

function rejectedToolHandoff(identity, args, execution, permissions, store) {
  const bound = identity.run;
  if (identity.signal?.aborted) return null;
  if (!bound || args?.claimId !== undefined) {
    return permissions.claim(bound?.projectId ?? args?.projectId, identity.member, {
      handoffId: bound?.handoffId ?? args?.handoffId, claimId: args?.claimId, runId: bound?.runId,
    }).item;
  }
  // An authenticated run can report the denial even before it claims its handoff.
  // Only the issued run identity determines where this audit record is published.
  const run = execution.getRun(bound.runId);
  if (run.project_id !== bound.projectId || run.handoff_id !== bound.handoffId || run.task_id !== bound.taskId ||
      run.recipient !== identity.member || run.ended_at || !['starting', 'running', 'waiting_approval'].includes(run.state) ||
      !['queued', 'claimed'].includes(run.handoff_status)) return null;
  const item = execution.getHandoff(run.project_id, run.handoff_id);
  const task = store.requireTask(run.project_id, run.task_id, identity.member, { active: true });
  if (item.kind !== 'assignment' || task.input_version !== item.input_version || item.input_version !== bound.inputVersion ||
      ['paused', 'pause_requested', 'cancelled', 'completed'].includes(task.status)) return null;
  return item;
}

function matchesShape(value, shape) {
  if (shape.anyOf) return shape.anyOf.some(option => matchesShape(value, option));
  if (shape.type === 'integer') return Number.isSafeInteger(value);
  if (shape.enum) return shape.enum.includes(value);
  if (Object.hasOwn(shape, 'const')) return value === shape.const;
  if (shape.type === 'array') {
    return Array.isArray(value) && value.length <= shape.maxItems && value.every(item => matchesShape(item, shape.items));
  }
  if (shape.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    if (!shape.properties) return true;
    return shape.required.every(key => Object.hasOwn(value, key)) &&
      Object.entries(value).every(([key, item]) => Object.hasOwn(shape.properties, key) && matchesShape(item, shape.properties[key]));
  }
  return typeof value === shape.type && (shape.type !== 'string' || value.length >= (shape.minLength ?? 0));
}

function callTool(name, input, identity, store, execution, chat, permissions) {
  const spec = availableTools(identity, chat, permissions).find(candidate => candidate.name === name);
  if (!spec) {
    throw new HubError(403, 'TOOL_FORBIDDEN', '该身份无权调用这个工具。');
  }
  const { required, properties } = spec.inputSchema;
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      required.some(key => !Object.hasOwn(input, key)) ||
      Object.keys(input).some(key => !Object.hasOwn(properties, key))) {
    throw new HubError(400, 'INVALID_INPUT', '工具参数缺失或包含未声明字段。');
  }
  for (const [key, value] of Object.entries(input)) {
    if (!matchesShape(value, properties[key])) throw new HubError(400, 'INVALID_INPUT', `工具参数 ${key} 的格式不正确。`);
  }
  const { projectId, taskId, ...body } = input;
  const actor = identity.member;
  if (identity.run) {
    const { projectId: boundProject, handoffId, runId } = identity.run;
    if (projectId !== boundProject || (body.handoffId && body.handoffId !== handoffId) ||
        (body.runId && body.runId !== runId)) {
      throw new HubError(403, 'RUN_SCOPE', '这个运行只能访问当次交办。');
    }
    body.handoffId = handoffId;
    body.runId = runId;
  }
  if (Object.hasOwn(actions, name)) {
    const [method, action] = actions[name];
    return permissions[method](projectId, actor, body, action, identity.signal, identity.run?.supportsTaskPermissions !== false);
  }
  switch (name) {
    case 'run_terminal_command':
    case 'inspect_browser_page':
    case 'write_external_file':
      return permissions.localOperation(projectId, actor, body, name, identity.signal);
    case 'report_tool_block': {
      const { item } = permissions.claim(projectId, actor, body);
      return store.operation(projectId, actor, body.requestId, 'report_tool_block', body, () =>
        permissions.recordToolBlock(item, actor, body.tool, body.reason));
    }
    case 'chat_list': return chat.list(projectId, actor, body);
    case 'chat_claim': return chat.claim(projectId, actor, body);
    case 'chat_reply': return chat.reply(projectId, actor, body);
    case 'send_handoff': return store.send(projectId, taskId, actor, body);
    case 'claim_next': return execution.claimNext(projectId, actor, body);
    case 'read_context': {
      const context = execution.readContext(projectId, actor, body);
      const executionPermissions = permissions?.context(projectId, actor, body, identity.run?.supportsTaskPermissions !== false);
      return { ...context, ...(executionPermissions && { executionPermissions }),
        ...(!identity.run && body.claimId && { speakingGuidance: assignmentGuidance(context.mode) }),
        ...(identity.workspace && { workspace: identity.workspace }) };
    }
    case 'read_evidence': {
      execution.readContext(projectId, actor, { handoffId: body.handoffId, claimId: body.claimId, runId: body.runId },
        { deliverRequirements: false });
      const { bytes, ...metadata } = store.evidence(projectId, body.evidenceId, actor, body.handoffId);
      const content = /^(text\/|application\/(?:json|xml))/.test(metadata.mimeType)
        ? { text: bytes.toString('utf8') } : { base64: bytes.toString('base64') };
      return { ...metadata, ...content };
    }
    case 'submit_evidence': return submitEvidence(store, execution, projectId, actor, body);
    case 'checkpoint': {
      const { note, completed, remaining, ...checkpoint } = body;
      if (note || completed || remaining) checkpoint.progress = { ...checkpoint.progress, note, completed, remaining };
      return execution.checkpoint(projectId, actor, checkpoint);
    }
    case 'finish': {
      const { publicSummary, ...finish } = body;
      if (!finish.summary?.trim() && publicSummary?.trim()) finish.summary = publicSummary;
      return execution.finish(projectId, actor, finish);
    }
    case 'control': {
      const { action, ...checkpoint } = body;
      return execution.checkpoint(projectId, actor, { ...checkpoint, progress: { note: body.note }, pauseAck: true });
    }
  }
}

export function mcpResponse(request, identity, store, execution, chat, permissions) {
  const id = request?.id ?? null;
  const reply = result => ({ jsonrpc: '2.0', id, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return error(-32600, 'Invalid Request');
  }
  if (!Object.hasOwn(request, 'id')) return null;
  switch (request.method) {
    case 'initialize': {
      const supported = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      const requested = request.params?.protocolVersion;
      return reply({ protocolVersion: supported.includes(requested) ? requested : supported[0],
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'our-future-hub', version: '1.0.0' } });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: availableTools(identity, chat, permissions) });
    case 'tools/call': {
      const success = value => reply({ structuredContent: value ?? { assignment: null },
        content: [{ type: 'text', text: JSON.stringify(value ?? { assignment: null }) }] });
      const failure = cause => {
        const name = request.params?.name;
        const args = request.params?.arguments;
        const isLocal = localTools.some(spec => spec.name === name);
        if (isLocal && !(cause instanceof HubError) && !(cause instanceof WorkflowPolicyError)) {
          cause = new HubError(400, 'INVALID_LOCAL_OPERATION', String(cause?.message ?? '操作参数无效。'));
        }
        if (permissions && typeof name === 'string' && name !== 'report_tool_block' &&
            (isLocal || Object.hasOwn(actions, name) || cause?.code === 'TOOL_FORBIDDEN')) {
          try {
            const item = rejectedToolHandoff(identity, args, execution, permissions, store);
            if (item) permissions.recordToolBlock(item, identity.member, name, cause.message);
          } catch (auditError) {
            // A closed, forged or unrelated claim must not publish into another task.
            if (!(auditError instanceof HubError) && !(auditError instanceof TypeError)) throw auditError;
          }
        }
        if (!(cause instanceof HubError) && !(cause instanceof WorkflowPolicyError)) throw cause;
        return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({
          code: cause.code, message: cause.message, current: cause.current ?? cause.details,
        }) }] });
      };
      try {
        const value = callTool(request.params?.name, request.params?.arguments ?? {}, identity, store, execution, chat, permissions);
        return value?.then ? value.then(success, failure) : success(value);
      } catch (cause) {
        return failure(cause);
      }
    }
    default: return error(-32601, 'Method not found');
  }
}
