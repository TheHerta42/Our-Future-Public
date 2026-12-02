import type { DirectoryPickResult } from '../types/hub';

interface BrowserWindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<{
    name: string;
  }>;
}

/**
 * 浏览器侧打开本地目录选择器（兜底方案）：
 * 优先调用 Chrome/Edge 的 File System Access API (`showDirectoryPicker`)，
 * 不支持时降级为 `<input type="file" webkitdirectory>`。
 * 注：受浏览器安全沙箱限制，前端只能读取到所选文件夹名，无法直接获取盘符与父级绝对路径。
 */
export async function pickDirectoryViaBrowser(): Promise<DirectoryPickResult> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { cancelled: true, source: 'browser_picker' };
  }

  const win = window as BrowserWindowWithDirectoryPicker;
  if (typeof win.showDirectoryPicker === 'function') {
    try {
      const handle = await win.showDirectoryPicker({ mode: 'read' });
      const folderName = handle?.name?.trim();
      if (!folderName) {
        return { cancelled: true, source: 'browser_picker' };
      }
      return {
        cancelled: false,
        folderName,
        isPartialBrowserPath: true,
        source: 'browser_picker',
      };
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return { cancelled: true, source: 'browser_picker' };
      }
      throw error;
    }
  }

  return await new Promise<DirectoryPickResult>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    document.body.appendChild(input);

    let settled = false;
    const cleanup = (result: DirectoryPickResult) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('focus', handleWindowFocus);
      input.remove();
      resolve(result);
    };

    const handleWindowFocus = () => {
      window.setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          cleanup({ cancelled: true, source: 'browser_picker' });
        }
      }, 350);
    };

    input.addEventListener('change', () => {
      const firstFile = input.files?.[0] as
        | (File & { webkitRelativePath?: string })
        | undefined;
      const rel = firstFile?.webkitRelativePath ?? '';
      const folderName = rel.split('/')[0]?.trim() || firstFile?.name?.trim();
      if (!folderName) {
        cleanup({ cancelled: true, source: 'browser_picker' });
        return;
      }
      cleanup({
        cancelled: false,
        folderName,
        isPartialBrowserPath: true,
        source: 'browser_picker',
      });
    });

    input.addEventListener('cancel', () => {
      cleanup({ cancelled: true, source: 'browser_picker' });
    });

    window.addEventListener('focus', handleWindowFocus, { once: true });
    input.click();
  });
}

