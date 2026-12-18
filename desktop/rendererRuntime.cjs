'use strict';
const { createRequire } = require('node:module');
const { join, resolve } = require('node:path');
const { existsSync } = require('node:fs');

function electronExecutable(root = resolve(__dirname, '..')) {
  const parent = root;
  try {
    const executable = createRequire(join(parent, 'desktop', 'package.json'))('electron');
    if (typeof executable === 'string' && existsSync(executable)) return executable;
  } catch { /* Report a missing installation without exposing arbitrary loader output. */ }
  throw new Error('未找到可用的桌面运行环境。请检查 desktop 依赖。');
}

function rendererMessage(details) {
  if (!details) return '';
  const code = Number.isInteger(details.exitCode) ? '（代码 ' + details.exitCode + '）' : '';
  return details.reason === 'launch-failed'
    ? '无法启动隔离的页面渲染进程' + code + '。请从常用 Windows 账户启动工作台。'
    : '桌面页面渲染进程意外退出' + code + '。';
}

module.exports = { electronExecutable, rendererMessage };
