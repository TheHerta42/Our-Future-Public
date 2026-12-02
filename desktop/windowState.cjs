'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WINDOW_STATE = {
  width: 1360,
  height: 860,
  x: undefined,
  y: undefined,
  isMaximized: false,
};

function clampWindowBounds(state, displays) {
  const safeWidth = Math.max(
    900,
    Math.min(2560, Number.isFinite(state.width) ? Math.round(state.width) : DEFAULT_WINDOW_STATE.width),
  );
  const safeHeight = Math.max(
    620,
    Math.min(1600, Number.isFinite(state.height) ? Math.round(state.height) : DEFAULT_WINDOW_STATE.height),
  );
  const isMaximized = Boolean(state.isMaximized);

  if (!Array.isArray(displays) || displays.length === 0) {
    return { width: safeWidth, height: safeHeight, x: undefined, y: undefined, isMaximized };
  }

  const hasCoords = Number.isFinite(state.x) && Number.isFinite(state.y);
  if (hasCoords) {
    const x = Math.round(state.x);
    const y = Math.round(state.y);
    // 窗口左上角与主要面积必须落在至少一块当前连接的屏幕工作区内，防止外接显示器拔出后窗口跑飞
    const visibleOnAny = displays.some((display) => {
      const area = display?.workArea;
      if (!area) return false;
      const right = x + Math.min(safeWidth, 320);
      const bottom = y + Math.min(safeHeight, 120);
      return (
        right > area.x + 40 &&
        x < area.x + area.width - 40 &&
        bottom > area.y + 40 &&
        y < area.y + area.height - 40
      );
    });
    if (visibleOnAny) {
      return { width: safeWidth, height: safeHeight, x, y, isMaximized };
    }
  }

  const primary = displays[0]?.workArea;
  if (!primary) {
    return { width: safeWidth, height: safeHeight, x: undefined, y: undefined, isMaximized };
  }

  const clampedW = Math.min(safeWidth, primary.width);
  const clampedH = Math.min(safeHeight, primary.height);
  return {
    width: clampedW,
    height: clampedH,
    x: Math.round(primary.x + (primary.width - clampedW) / 2),
    y: Math.round(primary.y + (primary.height - clampedH) / 2),
    isMaximized,
  };
}

function loadWindowState(filePath, displays) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return clampWindowBounds(parsed, displays);
    }
  } catch {
    // 首次运行或状态文件损坏时安全回落默认尺寸
  }
  return clampWindowBounds(DEFAULT_WINDOW_STATE, displays);
}

function saveWindowState(filePath, state) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify(
        {
          width: Math.round(state.width),
          height: Math.round(state.height),
          x: Number.isFinite(state.x) ? Math.round(state.x) : undefined,
          y: Number.isFinite(state.y) ? Math.round(state.y) : undefined,
          isMaximized: Boolean(state.isMaximized),
        },
        null,
        2,
      ),
      'utf8',
    );
  } catch {
    // 磁盘受限时静默忽略
  }
}

module.exports = {
  DEFAULT_WINDOW_STATE,
  clampWindowBounds,
  loadWindowState,
  saveWindowState,
};
