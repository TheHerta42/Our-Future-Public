import { useEffect, useId, useRef, useState } from 'react';
import { BookOpen, ChevronRight, ShieldCheck } from 'lucide-react';
import { WorkbenchDialog } from './WorkbenchDialog';
import { HubAdapterError, type AdapterCallOptions } from '../api/hubAdapter';
import { getMemberProfile, isAssistantMemberId, isWorkBuddyMember } from '../constants/members';
import type {
  AssistantMemberId, DirectoryPickResult, ExecutionPermissionGrant, ExecutionPermissionsRequest,
  ExecutionPermissionsSnapshot, ProjectTestCommand, ReferencePermission, TaskControlRequest, TaskSummary,
  WorkspaceToolPolicy,
} from '../types/hub';
import './TaskExecutionPermissions.css';

type ReferenceKind = ReferencePermission['kind'];
type HandoffChoice = NonNullable<ExecutionPermissionsRequest['executionPermissionHandoff']>;
type PickReference = (kind: ReferenceKind, initialPath?: string) => Promise<DirectoryPickResult | null>;
type LoadTests = (projectId: string, options?: AdapterCallOptions) => Promise<ProjectTestCommand[]>;

export const TASK_PERMISSIONS_UNSUPPORTED_REASON = 'provider_task_permissions_unsupported';

export function supportsManagedTaskPermissions(member: AssistantMemberId) {
  return member === 'codex' || member === 'deepseek' || member === 'gemini';
}

export interface ExecutionPermissionsApi {
  loadTests: LoadTests;
  pickReference?: PickReference;
  load: (projectId: string, taskId: string, options?: AdapterCallOptions) => Promise<ExecutionPermissionsSnapshot>;
  add: (projectId: string, taskId: string, request: ExecutionPermissionsRequest) => Promise<ExecutionPermissionsSnapshot>;
  revoke: (projectId: string, taskId: string, id: string) => Promise<ExecutionPermissionsSnapshot>;
}

interface ReferenceDraft {
  id: number;
  kind: ReferenceKind;
  path: string;
  members: AssistantMemberId[];
  list: boolean;
  read: boolean;
}

export interface PermissionDraft {
  workspaceToolPolicy?: WorkspaceToolPolicy;
  references: ReferenceDraft[];
  projectWrite: boolean;
  testIds: string[];
  executor?: AssistantMemberId;
}

export function emptyPermissionDraft(): PermissionDraft {
  return { references: [], projectWrite: false, testIds: [] };
}

export function createExecutionPermissions(draft: PermissionDraft, members: AssistantMemberId[],
  executor: AssistantMemberId | null, chooseExecutor: boolean): ExecutionPermissionsRequest | undefined {
  const requiresExecutor = draft.projectWrite || draft.testIds.length > 0;
  const chosenExecutor = chooseExecutor && draft.executor ? draft.executor : executor;
  if (requiresExecutor && (!chosenExecutor || !members.includes(chosenExecutor))) {
    throw new Error('请为修改项目文件或运行测试指定执行者。');
  }
  const references: ReferencePermission[] = [];
  for (const [index, row] of draft.references.entries()) {
    const path = row.path.trim();
    const selected = row.members.filter(member => members.includes(member));
    const list = row.kind === 'directory' && row.list;
    if (!path || !selected.length || (!list && !row.read)) {
      throw new Error(`请选择参考资料 ${index + 1} 的路径、权限和可用助手，或移除此项。`);
    }
    for (const member of selected) {
      const target = { path, kind: row.kind, member };
      if (list) references.push({ ...target, access: 'list' });
      if (row.read) references.push({ ...target, access: 'read' });
    }
  }
  const assignedExecutor = chooseExecutor ? (draft.executor ?? (requiresExecutor ? chosenExecutor : null)) : null;
  if (!references.length && !requiresExecutor && !assignedExecutor && draft.workspaceToolPolicy !== 'ask') return undefined;
  return {
    ...(draft.workspaceToolPolicy === 'ask' && { workspaceToolPolicy: draft.workspaceToolPolicy }),
    ...(references.length > 0 && { references }),
    ...(draft.projectWrite && { projectWrite: true }),
    ...(draft.testIds.length > 0 && { testIds: draft.testIds }),
    ...(assignedExecutor && { executor: assignedExecutor }),
  };
}

export function readExecutorHandoff(error: unknown) {
  if (!(error instanceof HubAdapterError) || error.serverCode !== 'EXECUTOR_PERMISSION_HANDOFF') return null;
  const { member, projectWrite, testIds, tests, confirmation } = error.current ?? {};
  if (!isAssistantMemberId(member) || typeof confirmation !== 'string') return null;
  const labels = new Map(Array.isArray(tests) ? tests
    .filter(test => typeof test?.id === 'string' && typeof test?.label === 'string').map(test => [test.id, test.label]) : []);
  return { member, projectWrite: projectWrite === true, confirmation,
    tests: Array.isArray(testIds) ? testIds.filter((id): id is string => typeof id === 'string')
      .map(id => ({ id, label: String(labels.get(id) ?? id) })) : [] };
}

type HandoffDetails = NonNullable<ReturnType<typeof readExecutorHandoff>>;

function WorkspaceToolPolicyField({ value = 'workspace', directory, disabled, onChange }: {
  value?: WorkspaceToolPolicy; directory?: string | null; disabled?: boolean; onChange: (value: WorkspaceToolPolicy) => void;
}) {
  const [help, setHelp] = useState(false);
  return <div className="wb-policy">
    <div className="wb-policy-title"><strong>工作区工具</strong>
      <button type="button" className="wb-policy-help" aria-haspopup="dialog" onClick={() => setHelp(true)}>
        <BookOpen size={15} aria-hidden="true" />查看权限说明
      </button>
    </div>
    {directory && <p className="approval-scope">绑定项目目录 <code>{directory}</code></p>}
    <label>终端与项目网页预览
      <select disabled={disabled} value={value} onChange={event => onChange(event.target.value === 'ask' ? 'ask' : 'workspace')}>
        <option value="workspace">工作区内直接运行</option>
        <option value="ask">每次运行前询问</option>
      </select>
    </label>
    {help && <WorkbenchDialog title="权限说明" icon={BookOpen} onClose={() => setHelp(false)}>
    <ul className="workspace-tool-rules">
      <li>按真实路径划定工作区。经 <code>..</code> 或文件链接指向绑定目录外的路径，也属于工作区外。</li>
      <li>日常交办和六个正式岗位适用同一默认规则。领取交办后可在项目内读取、创建、修改文件，运行受限的终端。</li>
      <li>若事项单独授权执行者修改或测试，只有当前执行者可以改文件或运行测试。使用终端还需项目写入授权。其他正式岗位可读取源码和预览项目网页。</li>
      <li>咨询交办只供助手阅读资料、项目源码和证据并答复。项目写入、测试、终端和浏览器操作须在正式交办中进行。</li>
      <li>Windows 终端可只读访问项目外的普通本机文件，供系统和编译器读取依赖。Hub 运行数据和凭据目录受保护。</li>
      <li>外部参考资料沿用已授予的列名或读取权限。写入外部文本文件时，逐次批准目标路径和改动。终端向外部目录导出图片等文件时，逐次批准完整命令和额外可写目录，授权只对这条命令有效。</li>
      <li>默认可直接预览工作区内的静态网页，如 <code>index.html</code>。按地址访问本机服务须逐次批准。工具不支持公网搜索。</li>
      <li>终端、项目补丁和工具受阻的原因可在事项的“工具记录”中查看。</li>
    </ul>
    </WorkbenchDialog>}
  </div>;
}

export function ExecutorHandoffConfirmation({ handoff, busy, onChoose, onCancel }: {
  handoff: HandoffDetails; busy: boolean; onChoose: (choice: HandoffChoice) => void; onCancel: () => void;
}) {
  const title = useId();
  return <div className="execution-handoff-confirmation" role="group" aria-labelledby={title}>
    <strong id={title}>确认执行权限交接</strong>
    <p>{getMemberProfile(handoff.member).name}将接手执行。是否授予以下事项权限？</p>
    <ul>
      {handoff.projectWrite && <li>修改当前项目文件</li>}
      {handoff.tests.map(({ id, label }) => <li key={id}>运行测试 <code>{label}</code></li>)}
    </ul>
    <div className="permission-actions">
      <button type="button" className="ink-button" disabled={busy} onClick={() => onChoose('grant')}>授权并交接</button>
      <button type="button" className="subtle-button" disabled={busy} onClick={() => onChoose('without')}>仅交接执行者</button>
      <button type="button" className="subtle-button" disabled={busy} onClick={onCancel}>取消</button>
    </div>
  </div>;
}

interface FieldsProps {
  directory?: string | null;
  projectId: string;
  members: AssistantMemberId[];
  executor: AssistantMemberId | null;
  executorChoices?: ReadonlyArray<{ member: AssistantMemberId; unavailable?: string | null }>;
  chooseExecutor?: boolean;
  draft: PermissionDraft;
  onChange: (change: (current: PermissionDraft) => PermissionDraft) => void;
  api: Pick<ExecutionPermissionsApi, 'loadTests' | 'pickReference'>;
  disabled?: boolean;
  existing?: ExecutionPermissionGrant[];
}

function PermissionFields({ projectId, members, executor, executorChoices, chooseExecutor, draft, onChange,
  api, disabled = false, existing = [] }: FieldsProps) {
  const nextId = useRef(0);
  const [catalog, setCatalog] = useState<ProjectTestCommand[] | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [pickerError, setPickerError] = useState<string | null>(null);
  const [picking, setPicking] = useState<number | null>(null);
  const { loadTests, pickReference } = api;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setCatalogError(null);
    void loadTests(projectId, { signal }).then(tests => {
      if (!signal.aborted) setCatalog(tests);
    }, error => {
      if (!signal.aborted) setCatalogError(error instanceof Error ? error.message : '无法读取本项目的测试命令。');
    });
    return () => controller.abort();
  }, [loadTests, projectId, catalogAttempt]);

  function updateReference(id: number, change: (row: ReferenceDraft) => ReferenceDraft) {
    onChange(current => ({ ...current, references: current.references.map(row => row.id === id ? change(row) : row) }));
  }

  async function pick(row: ReferenceDraft) {
    if (!pickReference || picking !== null) return;
    setPicking(row.id);
    setPickerError(null);
    try {
      const result = await pickReference(row.kind, row.path || undefined);
      if (result?.cancelled) return;
      if (!result?.path || result.isPartialBrowserPath) {
        setPickerError('当前选择器无法获取绝对路径，请直接填写路径。');
        return;
      }
      updateReference(row.id, current => current.kind === row.kind ? { ...current, path: result.path! } : current);
    } catch (error) {
      setPickerError(error instanceof Error ? error.message : '无法打开路径选择器，请直接填写绝对路径。');
    } finally {
      setPicking(null);
    }
  }

  const selectedExecutor = chooseExecutor && draft.executor ? draft.executor : executor;
  const writesGranted = existing.some(grant => grant.member === selectedExecutor && grant.kind === 'project_write');
  const testsGranted = new Set(existing.filter(grant => grant.member === selectedExecutor && grant.kind === 'test').map(grant => grant.testId));

  return <div className="permission-fields wb-access-grid">
    <section className="wb-references" aria-label="外部参考资料">
    <strong>外部参考资料</strong>
    {!draft.references.length && <p>需要查阅项目外的目录或文件时，再指定资料和可用助手。</p>}
    {draft.references.map((row, index) => <fieldset className="permission-reference" key={row.id} disabled={disabled}>
      <legend>参考资料 {index + 1}</legend>
      <label>范围类型
        <select value={row.kind} onChange={event => {
          const kind = event.target.value as ReferenceKind;
          updateReference(row.id, current => ({ ...current, kind, list: kind === 'directory' && current.list }));
        }}>
          <option value="directory">目录</option>
          <option value="file">文件</option>
        </select>
      </label>
      <label>绝对路径<input type="text" onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} value={row.path} onChange={event => {
        const path = event.target.value;
        updateReference(row.id, current => ({ ...current, path }));
      }} /></label>
      <div className="permission-actions">
        {pickReference && <button type="button" className="subtle-button" disabled={picking !== null}
          onClick={() => void pick(row)}>{picking === row.id ? '选择中…' : row.kind === 'directory' ? '选择目录' : '选择文件'}</button>}
        <button type="button" className="subtle-button" onClick={() => onChange(current => ({
          ...current, references: current.references.filter(item => item.id !== row.id),
        }))}>移除参考资料</button>
      </div>
      {row.kind === 'directory' && <label className="permission-checkbox"><input type="checkbox" checked={row.list}
        onChange={event => { const list = event.target.checked; updateReference(row.id, current => ({ ...current, list })); }} /> 只列文件名</label>}
      <label className="permission-checkbox"><input type="checkbox" checked={row.read}
        onChange={event => { const read = event.target.checked; updateReference(row.id, current => ({ ...current, read })); }} /> 允许读取内容</label>
      <fieldset className="permission-members"><legend>可以使用的助手</legend>
        {members.map(member => <label className="permission-checkbox" key={member}>
          <input type="checkbox" checked={row.members.includes(member)} onChange={event => {
            const checked = event.target.checked;
            updateReference(row.id, current => ({ ...current,
              members: checked ? [...current.members, member] : current.members.filter(item => item !== member),
            }));
          }} /> {getMemberProfile(member).name}
        </label>)}
      </fieldset>
    </fieldset>)}
    {pickerError && <p role="alert">{pickerError}</p>}
    <div className="permission-actions"><button type="button" className="subtle-button" disabled={disabled}
      onClick={() => {
        const id = Math.max(nextId.current, ...draft.references.map(row => row.id)) + 1;
        nextId.current = id;
        onChange(current => ({
          ...current, references: [...current.references, { id, kind: 'directory', path: '', members: [], list: false, read: false }],
        }));
      }}>添加参考资料</button></div>
    </section>
    <fieldset className="permission-reference wb-executor" disabled={disabled}>
      <legend>项目操作</legend>
      <p>仅需一人改文件或运行测试时，在这里指定执行者和范围。</p>
      {chooseExecutor && <label>执行者
        <select value={selectedExecutor ?? ''} onChange={event => {
          const member = event.target.value;
          onChange(current => ({ ...current, executor: isAssistantMemberId(member) ? member : undefined }));
        }}>
          <option value="">请选择执行者</option>
          {(executorChoices ?? members.map(member => ({ member, unavailable: null }))).map(({ member, unavailable }) =>
            <option value={member} key={member} disabled={Boolean(unavailable)}>
              {getMemberProfile(member).name}{unavailable && `（${unavailable}）`}
            </option>)}
        </select>
      </label>}
      {!chooseExecutor && selectedExecutor && <p>执行者 {getMemberProfile(selectedExecutor).name}</p>}
      {!chooseExecutor && !selectedExecutor && <p>请先指定执行者。</p>}
      {isWorkBuddyMember(selectedExecutor) && <p>WorkBuddy 可执行文本交办。项目写入与本机测试需要使用支持执行授权的助手。</p>}
      <label className="permission-checkbox">
        <input type="checkbox" checked={writesGranted || draft.projectWrite} disabled={writesGranted || (!chooseExecutor && !selectedExecutor)
          || (isWorkBuddyMember(selectedExecutor) && !draft.projectWrite)}
          onChange={event => { const projectWrite = event.target.checked; onChange(current => ({ ...current, projectWrite })); }} />
        允许执行者修改项目文件
      </label>
      <fieldset className="permission-members" disabled={!chooseExecutor && !selectedExecutor}>
        <legend>允许执行者运行的测试命令</legend>
        {catalog?.map(test => <label className="permission-checkbox" key={test.id}>
          <input type="checkbox" checked={testsGranted.has(test.id) || draft.testIds.includes(test.id)} disabled={testsGranted.has(test.id)
            || (isWorkBuddyMember(selectedExecutor) && !draft.testIds.includes(test.id))}
            onChange={event => {
              const checked = event.target.checked;
              onChange(current => ({ ...current,
                testIds: checked ? [...current.testIds, test.id] : current.testIds.filter(id => id !== test.id),
              }));
            }} /> {test.label}
        </label>)}
      </fieldset>
      {catalogError ? <p role="alert">{catalogError}{' '}
        <button type="button" className="subtle-button" onClick={() => setCatalogAttempt(value => value + 1)}>重试</button></p>
        : catalog === null ? <p role="status">正在读取测试命令…</p>
        : catalog.length === 0 && <p>本项目暂无可选测试命令。</p>}
    </fieldset>
  </div>;
}

function grantLabel(grant: ExecutionPermissionGrant) {
  if (grant.kind === 'project_write') return `修改项目文件${grant.path ? ` · ${grant.path}` : ''}`;
  if (grant.kind === 'test') return `运行测试 ${grant.label ?? grant.testId ?? ''}`;
  return `${grant.access === 'list' ? '只列文件名' : '读取内容'} · ${grant.path ?? ''}`;
}

export function TaskPermissionFields({ submitted, ...props }: FieldsProps & {
  submitted?: ExecutionPermissionsRequest;
}) {
  const [edit, setEdit] = useState<PermissionDraft | null>(null);
  const [error, setError] = useState('');
  const source = submitted ?? props.draft;
  const summary = [
    source.workspaceToolPolicy === 'ask' && '逐次询问',
    source.references?.length && '参考资料 ' + source.references.length,
    source.projectWrite && '指定写入',
    source.testIds?.length && '测试 ' + source.testIds.length,
    props.chooseExecutor && source.executor && '执行者 ' + getMemberProfile(source.executor).name,
  ].filter(Boolean).join(' · ');
  function apply() {
    if (!edit || props.disabled) return;
    try {
      createExecutionPermissions(edit, props.members, props.executor, !!props.chooseExecutor);
      props.onChange(() => edit);
      setEdit(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '请检查权限设置。');
    }
  }
  return <div className="wb-permission-setting">
    <button type="button" className="wb-permission-trigger" aria-haspopup="dialog" aria-expanded={!!edit}
      disabled={props.disabled} onClick={() => { setError(''); setEdit(props.draft); }}>
      <ShieldCheck size={18} aria-hidden="true" />
      <strong>执行权限</strong>
      <span>{summary || '默认 · 正式交办可在项目内改文件'}</span>
      <ChevronRight size={15} aria-hidden="true" />
    </button>
    {edit && <WorkbenchDialog title={submitted ? '已提交的执行权限' : '设置执行权限'} icon={ShieldCheck}
      onClose={() => setEdit(null)} wide closeLabel={submitted ? '关闭' : '取消'}>
      {submitted ? <ul className="permission-grants">
      <li>终端与项目网页预览 · {submitted.workspaceToolPolicy === 'ask' ? '每次运行前询问' : '工作区内直接运行'}</li>
      {submitted.references?.map((grant, index) => <li key={index}>{getMemberProfile(grant.member).name} · {grantLabel({ ...grant, id: '' })}</li>)}
      {submitted.projectWrite && <li>允许执行者修改项目文件</li>}
      {submitted.testIds?.map(id => <li key={id}>允许执行者运行测试 <code>{id}</code></li>)}
      </ul> : <div className="wb-permission-edit">
        <p className="wb-policy-intro">默认允许正式交办在项目内读写文件。咨询交办只读。需要限制执行者或增加外部资料时再调整。</p>
        <WorkspaceToolPolicyField value={edit.workspaceToolPolicy} directory={props.directory} disabled={props.disabled}
          onChange={workspaceToolPolicy => setEdit(current => current && ({ ...current, workspaceToolPolicy }))} />
        <PermissionFields {...props} draft={edit}
          onChange={change => { setError(''); setEdit(current => current && change(current)); }} />
        {props.members.some(member => !supportsManagedTaskPermissions(member)) && <p className="permission-provider-note">
          Antigravity当前的 Antigravity 通道暂不支持专门的资料、写入或测试授权。
          {props.members.some(supportsManagedTaskPermissions) ? '需要这些授权时，可选' + props.members.filter(supportsManagedTaskPermissions).map(member => getMemberProfile(member).name).join('、') + '。'
            : '当前项目没有支持这类事项的助手。'}
        </p>}
        <div className="wb-settings-actions">
          {error && <p role="alert">{error}</p>}
          <button type="button" className="subtle-button" onClick={() => {
            setError('');
            setEdit({ ...emptyPermissionDraft(), ...(!props.chooseExecutor && props.draft.executor && { executor: props.draft.executor }) });
          }}>恢复默认</button>
          <button type="button" className="ink-button" disabled={props.disabled} onClick={apply}>完成设置</button>
        </div>
      </div>}
    </WorkbenchDialog>}
  </div>;
}

interface EditorProps {
  directory?: string | null;
  task: TaskSummary;
  members: AssistantMemberId[];
  textReassignmentMembers?: AssistantMemberId[];
  api: ExecutionPermissionsApi;
  disabled: boolean;
  refreshKey: string;
  onControl?: (request: TaskControlRequest) => Promise<void>;
  onRefresh: () => void;
}

export function TaskPermissionEditor({ task, members, textReassignmentMembers = [], directory, api, disabled, refreshKey, onControl, onRefresh }: EditorProps) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<ExecutionPermissionsSnapshot | null>(null);
  const [draft, setDraft] = useState(emptyPermissionDraft);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [executorChoice, setExecutorChoice] = useState<AssistantMemberId | ''>('');
  const [replacementChoice, setReplacementChoice] = useState<AssistantMemberId | ''>('');
  const [confirmation, setConfirmation] = useState<{
    details: HandoffDetails; apply: (choice: HandoffChoice, confirmation: string) => Promise<void>;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const inFlight = useRef(false);
  const revision = useRef(0);
  const { projectId, taskId } = task;

  useEffect(() => {
    if (!open || busy) return;
    const controller = new AbortController();
    const { signal } = controller;
    const started = revision.current;
    void api.load(projectId, taskId, { signal }).then(value => {
      if (!signal.aborted && started === revision.current) setSnapshot(value);
    }, cause => {
      if (!signal.aborted && started === revision.current) setError(cause instanceof Error ? cause.message : '无法读取事项权限。');
    });
    return () => controller.abort();
  }, [api, open, busy, projectId, taskId, refreshKey, attempt]);

  async function mutate(operation: () => Promise<void>, onHandoff?: (choice: HandoffChoice, confirmation: string) => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    revision.current += 1;
    setBusy(true);
    setError(null);
    try {
      await operation();
      setConfirmation(null);
    } catch (cause) {
      const details = readExecutorHandoff(cause);
      if (details && onHandoff) setConfirmation({ details, apply: onHandoff });
      else {
        setError(cause instanceof Error ? cause.message : '无法保存事项权限。');
        if (cause instanceof HubAdapterError && cause.status === 409) {
          setConfirmation(null);
          onRefresh();
        }
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  async function add() {
    let request: ExecutionPermissionsRequest | undefined;
    try {
      request = createExecutionPermissions(draft, members, snapshot?.executor ?? null, false);
      if (!request) throw new Error('请选择要追加的权限。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法保存事项权限。');
      return;
    }
    const grant = request;
    await mutate(async () => {
      setSnapshot(await api.add(projectId, taskId, grant));
      setDraft(emptyPermissionDraft());
      setAdding(false);
    });
  }

  function reassign(recipient: AssistantMemberId, target: { handoffId: string } | { step: 'execute' }, onDone: () => void) {
    if (!onControl) return;
    const request: TaskControlRequest = {
      projectId, taskId, action: 'reassign', recipient, ...target,
      expectedVersion: task.currentVersion, expectedRevision: task.revision,
      requestId: globalThis.crypto?.randomUUID?.() ?? `executor-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    };
    const apply = async (choice?: HandoffChoice, executionPermissionConfirmation?: string) => {
      await onControl({ ...request, executionPermissionHandoff: choice, executionPermissionConfirmation });
      onDone();
      onRefresh();
    };
    void mutate(() => apply(), apply);
  }

  function switchExecutor() {
    if (!executorChoice) return;
    const executor = executorChoice;
    if (task.mode === 'workflow') {
      reassign(executor, { step: 'execute' }, () => setExecutorChoice(''));
      return;
    }
    const apply = async (choice?: HandoffChoice, executionPermissionConfirmation?: string) => {
      setSnapshot(await api.add(projectId, taskId, { executor, executionPermissionHandoff: choice, executionPermissionConfirmation }));
      setExecutorChoice('');
    };
    void mutate(() => apply(), apply);
  }

  const canSwitchExecutor = task.mode === 'daily' || Boolean(onControl && task.allowedActions.includes('reassign'));
  const unsupported = task.dispatch?.detail === TASK_PERMISSIONS_UNSUPPORTED_REASON ? task.dispatch : null;
  const compatibleMembers = members.filter(supportsManagedTaskPermissions);
  const blocked = unsupported ?? (task.dispatch?.detail === 'provider_session_busy' && task.dispatch.canRetry ? task.dispatch : null);
  const taskMembers = [...members, ...textReassignmentMembers];
  const replacements = (unsupported ? compatibleMembers : taskMembers).filter(member => member !== blocked?.recipient);
  const executors = task.mode === 'workflow' ? taskMembers : members;
  const locked = disabled || busy || Boolean(confirmation);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  return <details ref={detailsRef} id="task-execution-permissions" className="execution-permissions"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary aria-haspopup="dialog">执行权限</summary>
    {open && <WorkbenchDialog title="事项执行权限" subtitle={task.title} icon={ShieldCheck} wide busy={busy}
      onClose={() => { if (detailsRef.current) detailsRef.current.open = false; setOpen(false); }}>
    <div className="permission-fields wb-existing-permissions">
      {!snapshot && !error && <p role="status">正在读取事项权限…</p>}
      {error && <p role="alert">{error}{' '}{!snapshot && <button type="button" className="subtle-button"
        onClick={() => { setError(null); setAttempt(value => value + 1); }}>重试</button>}</p>}
      {snapshot && <>
        {blocked && !disabled && onControl && task.allowedActions.includes('reassign') && (
          replacements.length > 0 ? <div className="permission-actions">
            <label>受阻交办的新助手
              <select value={replacementChoice} disabled={locked} onChange={event => {
                const member = event.target.value;
                setReplacementChoice(isAssistantMemberId(member) ? member : '');
              }}>
                <option value="">请选择</option>
                {replacements.map(member => <option key={member} value={member}>{getMemberProfile(member).name}</option>)}
              </select>
            </label>
            <button type="button" className="ink-button" disabled={locked || !replacementChoice || !replacements.includes(replacementChoice)}
              onClick={() => replacementChoice && reassign(replacementChoice, { handoffId: blocked.handoffId }, () => setReplacementChoice(''))}>
              改派这条交办
            </button>
          </div> : <p>当前项目没有支持这类事项的助手。</p>
        )}
        <p>执行者 {snapshot.executor ? getMemberProfile(snapshot.executor).name : '未指定'}</p>
        <p className="wb-policy-intro">调整工具策略后立即生效。需要指定资料、写入范围或测试时，可在下方追加授权。</p>
        <WorkspaceToolPolicyField value={snapshot.workspaceToolPolicy} directory={directory} disabled={locked}
          onChange={workspaceToolPolicy => void mutate(async () => {
            setSnapshot(await api.add(projectId, taskId, { workspaceToolPolicy }));
          })} />
        {snapshot.grants.length === 0 ? <p>本事项暂无已保存的授权。</p> : <ul className="permission-grants">
          {snapshot.grants.map(grant => <li key={grant.id}>
            <span><strong>{getMemberProfile(grant.member).name}</strong> · {grantLabel(grant)}</span>
            {!disabled && <button type="button" className="subtle-button" disabled={locked}
              aria-label={`撤回${getMemberProfile(grant.member).name}的${grantLabel(grant)}权限`}
              onClick={() => void mutate(async () => setSnapshot(await api.revoke(projectId, taskId, grant.id)))}>撤回</button>}
          </li>)}
        </ul>}
        {!disabled && canSwitchExecutor && executors.some(member => member !== snapshot.executor) && <div className="permission-actions">
          <label>指定执行者
            <select value={executorChoice} disabled={locked} onChange={event => {
              const member = event.target.value;
              setExecutorChoice(isAssistantMemberId(member) ? member : '');
            }}>
              <option value="">请选择</option>
              {executors.filter(member => member !== snapshot.executor).map(member => <option key={member} value={member}>
                {getMemberProfile(member).name}
              </option>)}
            </select>
          </label>
          <button type="button" className="subtle-button" disabled={locked || !executorChoice || !executors.includes(executorChoice)} onClick={switchExecutor}>更新执行者</button>
        </div>}
        {confirmation && <ExecutorHandoffConfirmation handoff={confirmation.details} busy={busy}
          onChoose={choice => void mutate(() => confirmation.apply(choice, confirmation.details.confirmation), confirmation.apply)}
          onCancel={() => { setConfirmation(null); setError(null); }} />}
        {!disabled && (adding ? <>
          <PermissionFields projectId={projectId} members={members} executor={snapshot.executor} api={api} draft={draft}
            onChange={setDraft} disabled={locked} existing={snapshot.grants} />
          <div className="permission-actions">
            <button type="button" className="ink-button" disabled={locked} onClick={() => void add()}>保存授权</button>
            <button type="button" className="subtle-button" disabled={locked} onClick={() => { setAdding(false); setDraft(emptyPermissionDraft()); }}>取消追加</button>
          </div>
        </> : <div className="permission-actions"><button type="button" className="subtle-button" disabled={locked}
          onClick={() => setAdding(true)}>追加授权</button></div>)}
      </>}
    </div>
    </WorkbenchDialog>}
  </details>;
}
