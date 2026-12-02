import { useState, type FormEvent } from 'react';
import { FolderSearch, Plus } from 'lucide-react';
import type { DirectoryPickResult, WorkspaceSummary } from '../types/hub';

interface WorkspaceManagerProps {
  workspaces: WorkspaceSummary[];
  loading?: boolean;
  loadError?: string | null;
  onClose: () => void;
  onRefresh?: () => void;
  onPickDirectory: (initialPath?: string) => Promise<DirectoryPickResult>;
  onCreate?: (request: { name: string; directory: string }) => Promise<WorkspaceSummary>;
  onRename?: (workspaceId: string, name: string) => Promise<WorkspaceSummary>;
  onCreated: (workspace: WorkspaceSummary) => void;
}

export function WorkspaceManager({
  workspaces,
  loading,
  loadError,
  onClose,
  onRefresh,
  onPickDirectory,
  onCreate,
  onRename,
  onCreated,
}: WorkspaceManagerProps) {
  const [editor, setEditor] = useState<'add' | 'rename' | null>(null);
  const [editingId, setEditingId] = useState('');
  const [name, setName] = useState('');
  const [directory, setDirectory] = useState('');
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const closeEditor = () => {
    setEditor(null);
    setError(null);
  };

  const beginAdding = () => {
    setName('');
    setDirectory('');
    setError(null);
    setEditor('add');
  };

  const beginRenaming = (workspace: WorkspaceSummary) => {
    setEditingId(workspace.workspaceId);
    setName(workspace.name);
    setError(null);
    setEditor('rename');
  };

  const browseDirectory = async () => {
    setPicking(true);
    setError(null);
    try {
      const picked = await onPickDirectory(directory);
      if (picked.cancelled) return;
      if (picked.path) setDirectory(picked.path);
      else setError('无法读取目录的完整路径，请输入实际路径。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '打开目录选择器失败。');
    } finally {
      setPicking(false);
    }
  };

  const saveWorkspace = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || picking || !name.trim()) return;
    setSaving(true);
    setError(null);
    try {
      if (editor === 'add' && onCreate && directory.trim()) {
        onCreated(await onCreate({ name: name.trim(), directory: directory.trim() }));
      } else if (editor === 'rename' && onRename) {
        await onRename(editingId, name.trim());
      }
      closeEditor();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存工作区失败。');
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="inline-create-form workspace-manager" aria-label="工作区管理">
      <div className="form-header-mini">
        <strong>工作区</strong>
        <button type="button" className="ghost-link-btn" onClick={onClose} disabled={saving || picking}>
          关闭
        </button>
      </div>
      {loading && <p className="workspace-note" role="status">正在读取工作区…</p>}
      {loadError && (
        <div className="inline-alert inline-alert-error" role="alert">
          {loadError}{' '}
          {onRefresh && <button type="button" className="ghost-mini-btn" onClick={onRefresh}>重试</button>}
        </div>
      )}
      {!loading && !loadError && workspaces.length === 0 && (
        <p className="workspace-note">还没有工作区。可以添加一个已有目录。</p>
      )}
      {workspaces.length > 0 && (
        <ul className="workspace-manager-list">
          {workspaces.map((workspace) => (
            <li key={workspace.workspaceId}>
              <div className="workspace-manager-title">
                <strong>{workspace.name}</strong>
                {onRename && (editor !== 'rename' || editingId !== workspace.workspaceId) && (
                  <button
                    type="button"
                    className="ghost-link-btn"
                    aria-label={`修改工作区名称 ${workspace.name}`}
                    disabled={saving || picking}
                    onClick={() => beginRenaming(workspace)}
                  >
                    改名
                  </button>
                )}
              </div>
              <span className="workspace-directory">{workspace.directory}</span>
              {!workspace.available && <span className="workspace-note">目录不可用</span>}
              {editor === 'rename' && editingId === workspace.workspaceId && (
                <form className="workspace-editor" onSubmit={(event) => void saveWorkspace(event)}>
                  <input
                    type="text"
                    aria-label="工作区名称"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    disabled={saving}
                    autoFocus
                    required
                  />
                  {error && <div className="inline-alert inline-alert-error" role="alert">{error}</div>}
                  <div className="workspace-editor-actions">
                    <button type="button" className="ghost-link-btn" onClick={closeEditor} disabled={saving}>取消</button>
                    <button type="submit" className="subtle-button" disabled={saving || !name.trim()}>保存名称</button>
                  </div>
                </form>
              )}
            </li>
          ))}
        </ul>
      )}
      {editor === 'add' && (
        <form className="workspace-editor" onSubmit={(event) => void saveWorkspace(event)}>
          <input
            type="text"
            aria-label="工作区名称"
            placeholder="工作区名称"
            value={name}
            onChange={(event) => setName(event.target.value)}
            disabled={saving}
            autoFocus
            required
          />
          <div className="workspace-picker-row">
            <input
              type="text"
              aria-label="工作区目录"
              placeholder="已有目录的完整路径"
              value={directory}
              onChange={(event) => setDirectory(event.target.value)}
              disabled={saving || picking}
              required
            />
            <button
              type="button"
              className="workspace-browse-btn"
              disabled={saving || picking}
              onClick={() => void browseDirectory()}
            >
              <FolderSearch size={12} aria-hidden="true" />
              选目录
            </button>
          </div>
          {error && <div className="inline-alert inline-alert-error" role="alert">{error}</div>}
          <div className="workspace-editor-actions">
            <button type="button" className="ghost-link-btn" onClick={closeEditor} disabled={saving || picking}>取消</button>
            <button type="submit" className="subtle-button" disabled={saving || picking || !name.trim() || !directory.trim()}>
              保存工作区
            </button>
          </div>
        </form>
      )}
      {editor !== 'add' && onCreate && (
        <button type="button" className="subtle-button" onClick={beginAdding} disabled={saving || picking}>
          <Plus size={12} aria-hidden="true" /> 添加工作区
        </button>
      )}
    </section>
  );
}
