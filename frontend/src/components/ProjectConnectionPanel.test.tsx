import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { HubAdapterError } from '../api/hubAdapter';
import type { AssistantMemberId, ProjectConnections } from '../types/hub';
import { ProjectConnectionPanel } from './ProjectConnectionPanel';

const directory = 'D:\\Projects\\Shared';

const connection: ProjectConnections = {
  projectId: 'shared', directory,
  apps: [
    { member: 'codex', state: 'authorization_required', detail: null, nativeProjectId: null, runnable: false },
    { member: 'antigravity', state: 'authorization_required', detail: null, nativeProjectId: null, runnable: false },
    { member: 'deepseek', state: 'manual', detail: null, nativeProjectId: null, runnable: false },
  ],
};

function completeMember(member: AssistantMemberId): ProjectConnections {
  return { ...connection, apps: connection.apps.map(app => app.member === member
    ? { ...app, state: 'linked', nativeProjectId: 'native-linked', runnable: true }
    : app) };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(complete => { resolve = complete; });
  return { promise, resolve };
}

function subject(onAuthorizeDirectory: (member: AssistantMemberId, directory: string) => Promise<void>) {
  return {
    projectName: '测试目录', open: true, onOpenChange: vi.fn(),
    connections: connection, workspaceLabel: directory, refreshError: null, onRefresh: vi.fn(),
    onPickDirectory: async () => ({ cancelled: true, source: 'desktop_app' as const }),
    onUpdate: async () => {}, onAuthorizeDirectory,
  };
}

describe('项目目录授权', () => {
  it('一键连接只授权核对过的目录，登录错误不会被桌面桥旧提示盖住',async()=>{
    const user=userEvent.setup();
    const onConnect=vi.fn().mockResolvedValue(undefined);
    const props=subject(vi.fn());
    const status:ProjectConnections={...connection,apps:[{
      member:'antigravity',state:'manual',directAvailable:true,runnable:false,nativeProjectId:null,
      detail:'请先登录本机 Antigravity CLI，再点一键连接。'
    }]};
    render(<ProjectConnectionPanel {...props} connections={status} onConnect={onConnect}/>);
    expect(screen.getByText(/请先登录本机/)).toBeVisible();
    await user.click(screen.getByRole('button',{name:'一键连接'}));
    expect(onConnect).toHaveBeenCalledExactlyOnceWith(directory,directory);
    expect(props.onAuthorizeDirectory).not.toHaveBeenCalled();
  });
  it('只向点名的助手逐一提交同一目录，保留失败成员的单独入口', async () => {
    const user = userEvent.setup();
    const first = deferred();
    const authorize = vi.fn<(member: AssistantMemberId, directory: string) => Promise<void>>()
      .mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('客户端暂不可用。')).mockResolvedValueOnce(undefined);
    const props = subject(authorize);
    const view = render(<ProjectConnectionPanel {...props} />);
    const group = screen.getByRole('button', { name: '授权Codex、Antigravity使用此目录' });
    expect(group).toHaveAccessibleDescription(directory);
    expect(authorize).not.toHaveBeenCalled();
    await user.click(group);
    expect(authorize.mock.calls).toEqual([['codex', directory]]);
    expect(group).toBeDisabled();
    expect(screen.getAllByRole('button', { name: '授权此目录并关联' }).every(button => button.hasAttribute('disabled'))).toBe(true);

    view.rerender(<ProjectConnectionPanel {...props} connections={completeMember('codex')} />);
    await act(async () => first.resolve());
    expect(authorize.mock.calls).toEqual([['codex', directory], ['antigravity', directory]]);
    expect(await screen.findByRole('alert')).toHaveTextContent('已提交Codex的目录授权。Antigravity未确认授权。客户端暂不可用。');
    expect(props.onRefresh).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: /使用此目录/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '授权此目录并关联' }));
    expect(authorize.mock.calls.at(-1)).toEqual(['antigravity', directory]);
    expect(authorize.mock.calls.filter(([member]) => member === 'codex')).toHaveLength(1);
  });

  it.each(['changed directory', 'closed panel'] as const)('目录变化或离开界面时停止余下授权（%s）', async (change) => {
    const user = userEvent.setup();
    const first = deferred();
    const authorize = vi.fn<(member: AssistantMemberId, directory: string) => Promise<void>>().mockReturnValue(first.promise);
    const props = subject(authorize);
    const view = render(<ProjectConnectionPanel {...props} />);
    const button = screen.getByRole('button', { name: '授权Codex、Antigravity使用此目录' });
    const field = screen.getByLabelText('本机协作目录');
    await user.clear(field);
    expect(button).toBeDisabled();
    await user.type(field, directory);
    await user.click(button);

    if (change === 'changed directory') {
      view.rerender(<ProjectConnectionPanel {...props} connections={{ ...connection, directory: `${directory}-new` }} />);
    } else {
      view.unmount();
    }
    await act(async () => first.resolve());
    await waitFor(() => expect(authorize.mock.calls).toEqual([['codex', directory]]));
    if (change === 'changed directory') expect(await screen.findByRole('alert')).toHaveTextContent('后续授权已停止');
  });

  it('Hub 报告目录冲突时停止提交给其余助手', async () => {
    const authorize = vi.fn<(member: AssistantMemberId, directory: string) => Promise<void>>()
      .mockRejectedValueOnce(new HubAdapterError('CONFLICT', '登记目录已变更。', { status: 409 }));
    const props = subject(authorize);
    const allPending: ProjectConnections = { ...connection,
      apps: connection.apps.map(app => ({ ...app, state: 'authorization_required' })),
    };
    render(<ProjectConnectionPanel {...props} connections={allPending} />);
    await userEvent.setup().click(screen.getByRole('button', { name: '授权Codex、Antigravity、DeepSeek使用此目录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('登记目录已变更。后续授权已停止');
    expect(authorize.mock.calls).toEqual([['codex', directory]]);
    expect(props.onRefresh).toHaveBeenCalledOnce();
  });
});
