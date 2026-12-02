'use strict';

const { app, BaseWindow, dialog } = require('electron');
const file = process.env.OUR_FUTURE_PICK_KIND === 'file';

app.setName('Our Future 目录选择');
app.setPath('userData', process.env.OUR_FUTURE_PICKER_PROFILE);
app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const owner = new BaseWindow({
    title: file ? 'Our Future · 选择参考文件' : 'Our Future · 选择目录',
    width: 360,
    height: 112,
    show: true,
    minimizable: false,
    maximizable: false,
    alwaysOnTop: true,
  });
  owner.focus();
  const selection = await dialog.showOpenDialog(owner, {
    title: file ? '选择参考文件' : '选择目录',
    defaultPath: process.env.OUR_FUTURE_PICK_INITIAL_PATH || undefined,
    buttonLabel: file ? '选择此文件' : '选择此文件夹',
    properties: [file ? 'openFile' : 'openDirectory', 'dontAddToRecent'],
  });
  const output = selection.canceled ? '' : Buffer.from(selection.filePaths[0], 'utf8').toString('base64');
  process.stdout.write(output, () => app.exit(0));
}).catch(() => app.exit(1));
