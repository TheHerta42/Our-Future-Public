'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const desktopApi = Object.freeze({
  isDesktop: true,
  platform: process.platform,

  getAppStatus() {
    return ipcRenderer.invoke('desktop:get-status');
  },

  pickDirectory(initialPath) {
    return ipcRenderer.invoke(
      'desktop:pick-directory',
      typeof initialPath === 'string' ? initialPath : undefined,
    );
  },

  openPathInExplorer(targetPath) {
    return ipcRenderer.invoke(
      'desktop:open-path',
      typeof targetPath === 'string' ? targetPath : '',
    );
  },

  notify(payload) {
    if (!payload || typeof payload !== 'object') {
      return Promise.resolve({ shown: false });
    }
    return ipcRenderer.invoke('desktop:notify', {
      title: typeof payload.title === 'string' ? payload.title : '',
      body: typeof payload.body === 'string' ? payload.body : '',
      projectId: typeof payload.projectId === 'string' ? payload.projectId : undefined,
      taskId: typeof payload.taskId === 'string' ? payload.taskId : undefined,
      openApprovals: payload.openApprovals === true,
    });
  },

  restartHub() {
    return ipcRenderer.invoke('desktop:restart-hub');
  },

  openLogsFolder() {
    return ipcRenderer.invoke('desktop:open-logs');
  },

  quitApp() {
    return ipcRenderer.invoke('desktop:quit');
  },

  onFocusTask(listener) {
    if (typeof listener !== 'function') {
      return () => {};
    }
    const wrapped = (_event, payload) => {
      if (payload && typeof payload === 'object') {
        listener({
          projectId:
            typeof payload.projectId === 'string' ? payload.projectId : undefined,
          taskId: typeof payload.taskId === 'string' ? payload.taskId : undefined,
          openApprovals: payload.openApprovals === true,
        });
      }
    };
    ipcRenderer.on('desktop:focus-task', wrapped);
    return () => {
      ipcRenderer.removeListener('desktop:focus-task', wrapped);
    };
  },
});

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('ourFutureDesktop', desktopApi);
}
