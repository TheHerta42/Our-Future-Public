import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { HubAdapterError } from '../api/hubAdapter';
import { normalizeTask } from '../api/normalize';
import { ALL_ASSISTANTS, DEFAULT_WORKFLOW_ROLES } from '../constants/members';
import type { WorkflowInfo } from '../types/hub';
import { workflowControlAnchor } from './WorkflowControls';
import { WorkflowDelegationForm } from './WorkflowDelegation';

const task = normalizeTask({
  projectId: 'test-project', taskId: 'work', mode: 'workflow', currentVersion: 'v2', revision: 4, status: 'active',
})!;
const workflow: WorkflowInfo = {
  workflowId: 'round', inputVersion: 'v2', status: 'active', step: 'execute', roles: DEFAULT_WORKFLOW_ROLES,
  currentHandoffId: 'execute-1', currentHandoffStatus: 'claimed', currentHandoffStarted: true,
};
const anchor = workflowControlAnchor(task, workflow);

it('咨询选择停稳并等回复时，仍以当前正式交办为准', async () => {
  const user = userEvent.setup();
  const onControl = vi.fn().mockResolvedValue(undefined);
  render(<WorkflowDelegationForm draft={{ kind: 'assist', anchor }} task={task} workflow={workflow}
    members={ALL_ASSISTANTS} onControl={onControl} onClose={vi.fn()} onRefresh={vi.fn()} />);
  expect(screen.queryByRole('option', { name: 'DeepSeek' })).toBeNull();
  await user.selectOptions(screen.getByLabelText('协助人'), 'antigravity');
  await user.type(screen.getByLabelText('希望协助人核对的问题'), '请核对这条数据。');
  await user.selectOptions(screen.getByLabelText('当前负责人如何继续'), 'wait');
  await user.click(screen.getByRole('button', { name: '发出协助请求' }));
  await waitFor(() => expect(onControl).toHaveBeenCalledWith(expect.objectContaining({
    action: 'request_workflow_assistance', workflowId: 'round', handoffId: 'execute-1', expectedVersion: 'v2',
    recipient: 'antigravity', question: '请核对这条数据。', mode: 'wait',
  })));
});

it('换人时携带本棒模型，并沿用已有执行权限确认', async () => {
  const user = userEvent.setup();
  const onControl = vi.fn().mockRejectedValueOnce(new HubAdapterError('CONFLICT', '确认执行权限交接', {
    status: 409, serverCode: 'EXECUTOR_PERMISSION_HANDOFF',
    current: { member: 'codex', projectWrite: true, testIds: [], confirmation: 'grant-scope' },
  })).mockResolvedValueOnce(undefined);
  const getModels = vi.fn().mockResolvedValue({
    probed: true, managed: true, defaultModel: null, candidates: ['local-model'], authStatus: 'ready',
    note: null, switchSupported: true,
  });
  render(<WorkflowDelegationForm draft={{ kind: 'retarget', anchor }} task={task} workflow={workflow}
    members={ALL_ASSISTANTS} getModels={getModels} onControl={onControl} onClose={vi.fn()} onRefresh={vi.fn()} />);
  await user.selectOptions(screen.getByLabelText('接手人'), 'codex');
  await screen.findByRole('option', { name: 'local-model' });
  await user.selectOptions(screen.getByLabelText('本棒模型'), 'local-model');
  await user.click(screen.getByRole('button', { name: '确认更换' }));
  await screen.findByRole('group', { name: '确认执行权限交接' });
  expect(onControl).toHaveBeenCalledOnce();
  expect(onControl).toHaveBeenCalledWith(expect.objectContaining({
    action: 'retarget_workflow', workflowId: 'round', handoffId: 'execute-1', recipient: 'codex', requestedModel: 'local-model',
  }));
  await user.click(screen.getByRole('button', { name: '授权并交接' }));
  await waitFor(() => expect(onControl).toHaveBeenCalledTimes(2));
  expect(onControl).toHaveBeenLastCalledWith({
    ...onControl.mock.calls[0][0], executionPermissionHandoff: 'grant', executionPermissionConfirmation: 'grant-scope',
  });
});
