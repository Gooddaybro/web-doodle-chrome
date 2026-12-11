(function (global) {
  'use strict';

  const STORAGE_KEY = 'webDoodleSettingsV1';
  const PAGE_STORAGE_PREFIX = 'webDoodlePageV1:';

  const DEFAULT_COLORS = [
    '#38d975', // 绿色（默认）
    '#ff4d6d', // 红色
    '#ffe636', // 荧光黄
    '#38bdf8', // 天空蓝
    '#ff922b', // 活力橙
    '#b197fc'  // 薰衣草紫
  ];

  function detectMacPlatform(nav) {
    const n = nav || (typeof navigator !== 'undefined' ? navigator : null);
    if (!n) return false;
    const platform = (n.userAgentData && n.userAgentData.platform) || n.platform || '';
    if (/mac/i.test(platform)) return true;
    const ua = n.userAgent || '';
    return /Macintosh|Mac OS X/i.test(ua);
  }

  const IS_MAC = detectMacPlatform();

  const WIN_DEFAULT_SHORTCUTS = {
    toggle: 'Alt+Q',
    exit: 'Esc',
    passthrough: 'V',
    toggleVisibility: 'Alt+H',
    highlighter: 'H',
    pen: 'P',
    eraser: 'E',
    sizeUp: ']',
    sizeDown: '[',
    undo: 'Ctrl+Z',
    redo: 'Ctrl+Y',
    clear: 'Shift+X',
    nextColor: 'C',
    color1: '1',
    color2: '2',
    color3: '3',
    color4: '4',
    color5: '5',
    color6: '6'
  };

  const MAC_DEFAULT_SHORTCUTS = Object.assign({}, WIN_DEFAULT_SHORTCUTS, {
    undo: 'Meta+Z',
    redo: 'Shift+Meta+Z'
  });

  function getDefaultShortcuts(isMac) {
    const mac = typeof isMac === 'boolean' ? isMac : IS_MAC;
    return Object.assign({}, mac ? MAC_DEFAULT_SHORTCUTS : WIN_DEFAULT_SHORTCUTS);
  }

  const DEFAULT_SHORTCUTS = getDefaultShortcuts(IS_MAC);

  const SHORTCUT_META = [
    {
      action: 'toggle',
      label: '开关涂鸦模式',
      group: '模式与显示',
      hint: IS_MAC
        ? '任意网页可直接触发，建议带 ⌥ (Option) 或 F 键'
        : '任意网页可直接触发，建议带 Alt 或 F 键'
    },
    { action: 'exit', label: '退出涂鸦（保留笔迹）', group: '模式与显示', hint: '隐藏工具栏并恢复正常点击网页' },
    { action: 'passthrough', label: '指针穿透开关', group: '模式与显示', hint: '保持工具栏显示，临时正常点击/选字' },
    { action: 'toggleVisibility', label: '显示 / 隐藏当前页笔迹', group: '模式与显示', hint: '一键暂时隐藏或恢复画面上的全部涂鸦' },

    { action: 'highlighter', label: '切换到荧光笔', group: '画笔与工具', hint: '半透明高亮，按住 Shift 可画直线' },
    { action: 'pen', label: '切换到画笔', group: '画笔与工具', hint: '实色平滑线条，按住 Shift 可画直线' },
    { action: 'eraser', label: '切换到橡皮擦', group: '画笔与工具', hint: '划过笔迹即可整笔擦除，支持撤销' },
    { action: 'sizeUp', label: '笔触变粗', group: '画笔与工具', hint: '增大当前工具粗细' },
    { action: 'sizeDown', label: '笔触变细', group: '画笔与工具', hint: '减小当前工具粗细' },

    { action: 'undo', label: '撤销', group: '编辑与操作', hint: '撤销上一笔、擦除或清屏' },
    { action: 'redo', label: '重做', group: '编辑与操作', hint: '恢复刚刚撤销的操作' },
    { action: 'clear', label: '清空当前页涂鸦', group: '编辑与操作', hint: '清空后仍可通过撤销恢复' },

    { action: 'nextColor', label: '循环切换下一个颜色', group: '颜色切换', hint: '在 6 个预设颜色间快速轮换' },
    { action: 'color1', label: '切换到颜色 1', group: '颜色切换', hint: '快速选中第 1 个预设色' },
    { action: 'color2', label: '切换到颜色 2', group: '颜色切换', hint: '快速选中第 2 个预设色' },
    { action: 'color3', label: '切换到颜色 3', group: '颜色切换', hint: '快速选中第 3 个预设色' },
    { action: 'color4', label: '切换到颜色 4', group: '颜色切换', hint: '快速选中第 4 个预设色' },
    { action: 'color5', label: '切换到颜色 5', group: '颜色切换', hint: '快速选中第 5 个预设色' },
    { action: 'color6', label: '切换到颜色 6', group: '颜色切换', hint: '快速选中第 6 个预设色' }
  ];

  const DEFAULT_SETTINGS = {
    shortcuts: Object.assign({}, DEFAULT_SHORTCUTS),
    colors: DEFAULT_COLORS.slice(),
    colorsExplicit: false,
    defaultTool: 'pen',
    defaultToolExplicit: false,
    highlighterSize: 22,
    highlighterOpacity: 0.38,
    penSize: 4,
    penOpacity: 1,
    eraserRadius: 14,
    showToast: true,
    persistPerPage: false,
    toolbarTheme: 'auto'
  };

  const CODE_TO_KEY = {
    Escape: 'Esc',
    Space: 'Space',
    Enter: 'Enter',
    NumpadEnter: 'Enter',
    Backspace: 'Backspace',
    Delete: 'Delete',
    Tab: 'Tab',
    ArrowUp: 'Up',
    ArrowDown: 'Down',
    ArrowLeft: 'Left',
    ArrowRight: 'Right',
    BracketLeft: '[',
    BracketRight: ']',
    Minus: '-',
    Equal: '=',
    Semicolon: ';',
    Quote: "'",
    Comma: ',',
    Period: '.',
    Slash: '/',
    Backslash: '\\',
    Backquote: '`',
    Home: 'Home',
    End: 'End',
    PageUp: 'PageUp',
    PageDown: 'PageDown',
    Insert: 'Insert'
  };

  const MODIFIER_CODES = new Set([
    'ControlLeft', 'ControlRight',
    'ShiftLeft', 'ShiftRight',
    'AltLeft', 'AltRight',
    'MetaLeft', 'MetaRight'
  ]);

  function normalizePrimaryKey(code, key) {
    if (code && MODIFIER_CODES.has(code)) return '';
    if (code) {
      if (CODE_TO_KEY[code]) return CODE_TO_KEY[code];
      if (/^Key([A-Z])$/.test(code)) return code.slice(3);
      if (/^Digit([0-9])$/.test(code)) return code.slice(5);
      if (/^Numpad([0-9])$/.test(code)) return code.slice(6);
      if (/^F([1-9]|1[0-2])$/.test(code)) return code;
    }
    if (!key) return '';
    if (key === 'Control' || key === 'Shift' || key === 'Alt' || key === 'Meta' || key === 'Process' || key === 'Dead') {
      return '';
    }
    if (key === 'Escape') return 'Esc';
    if (key === ' ') return 'Space';
    if (key.length === 1) return key.toUpperCase();
    return key;
  }

  function eventToCombo(e) {
    const primary = normalizePrimaryKey(e.code, e.key);
    if (!primary) return '';

    const parts = [];
    if (e.ctrlKey) parts.push('Ctrl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey) parts.push('Meta');
    parts.push(primary);
    return parts.join('+');
  }

  function normalizeComboString(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const tokens = raw.split('+').map((s) => s.trim()).filter(Boolean);
    if (tokens.length === 0) return '';

    let ctrl = false;
    let alt = false;
    let shift = false;
    let meta = false;
    let primary = '';

    for (const token of tokens) {
      const lower = token.toLowerCase();
      if (lower === 'ctrl' || lower === 'control' || token === '⌃') ctrl = true;
      else if (lower === 'alt' || lower === 'option' || token === '⌥') alt = true;
      else if (lower === 'shift' || token === '⇧') shift = true;
      else if (lower === 'meta' || lower === 'cmd' || lower === 'command' || token === '⌘') meta = true;
      else if (lower === 'escape' || lower === 'esc') primary = 'Esc';
      else if (lower === 'space') primary = 'Space';
      else if (token.length === 1) primary = token.toUpperCase();
      else primary = token;
    }

    if (!primary) return '';
    const out = [];
    if (ctrl) out.push('Ctrl');
    if (alt) out.push('Alt');
    if (shift) out.push('Shift');
    if (meta) out.push('Meta');
    out.push(primary);
    return out.join('+');
  }

  function hasModifierOrFunctionKey(combo) {
    if (!combo) return false;
    return /(^|\+)(Ctrl|Alt|Meta)\+/.test(combo) || /^F([1-9]|1[0-2])$/.test(combo);
  }

  const MAC_MODIFIER_SYMBOLS = {
    Ctrl: '⌃',
    Alt: '⌥',
    Shift: '⇧',
    Meta: '⌘'
  };

  function formatComboForDisplay(combo, isMac) {
    if (!combo) return '未设置';
    const mac = typeof isMac === 'boolean' ? isMac : IS_MAC;
    if (!mac) return combo;
    const norm = normalizeComboString(combo);
    if (!norm) return combo;
    return norm
      .split('+')
      .map((part) => MAC_MODIFIER_SYMBOLS[part] || part)
      .join('+');
  }

  const WIN_RESERVED_HINTS = {
    'Alt+D': 'Alt+D 会被 Chrome 浏览器优先占用（定位到地址栏），建议改用 Alt+Q 或 F2',
    'Ctrl+L': 'Ctrl+L 会被 Chrome 浏览器占用（定位到地址栏），建议换一个组合键',
    'Ctrl+T': 'Ctrl+T 会被 Chrome 浏览器占用（新建标签页），建议换一个组合键',
    'Ctrl+W': 'Ctrl+W 会被 Chrome 浏览器占用（关闭标签页），建议换一个组合键',
    'Ctrl+N': 'Ctrl+N 会被 Chrome 浏览器占用（新建窗口），建议换一个组合键'
  };

  const MAC_RESERVED_HINTS = {
    'Meta+Q': '⌘+Q 会直接退出整个 Chrome（macOS 系统级占用），无法作为扩展快捷键，建议改用 ⌥ 组合或 F 键',
    'Shift+Meta+Q': '⇧+⌘+Q 会触发 macOS 注销登录（系统级占用），请勿绑定',
    'Meta+H': '⌘+H 会隐藏整个 Chrome 窗口（macOS 系统级占用），建议改用 ⌥+H',
    'Alt+Meta+H': '⌥+⌘+H 会隐藏其他应用（macOS 系统级占用），建议换一个组合键',
    'Meta+W': '⌘+W 会被 Chrome 浏览器占用（关闭标签页），建议换一个组合键',
    'Shift+Meta+W': '⇧+⌘+W 会被 Chrome 浏览器占用（关闭窗口），建议换一个组合键',
    'Meta+T': '⌘+T 会被 Chrome 浏览器占用（新建标签页），建议换一个组合键',
    'Meta+N': '⌘+N 会被 Chrome 浏览器占用（新建窗口），建议换一个组合键',
    'Meta+L': '⌘+L 会被 Chrome 浏览器占用（定位到地址栏），建议换一个组合键',
    'Meta+M': '⌘+M 会最小化当前窗口（macOS 系统级占用），建议换一个组合键',
    'Meta+R': '⌘+R 会被 Chrome 浏览器占用（刷新页面），建议换一个组合键',
    'Meta+Y': '⌘+Y 会被 Chrome 浏览器占用（打开历史记录），重做建议使用 ⇧+⌘+Z',
    'Meta+,': '⌘+, 会打开 Chrome 设置，建议换一个组合键'
  };

  const BROWSER_RESERVED_HINTS = IS_MAC ? MAC_RESERVED_HINTS : WIN_RESERVED_HINTS;

  function getReservedWarning(combo, isMac) {
    const norm = normalizeComboString(combo);
    const mac = typeof isMac === 'boolean' ? isMac : IS_MAC;
    const hints = mac ? MAC_RESERVED_HINTS : WIN_RESERVED_HINTS;
    return hints[norm] || '';
  }

  function findShortcutConflict(shortcuts, targetAction, combo) {
    const norm = normalizeComboString(combo);
    if (!norm) return null;
    for (const key of Object.keys(shortcuts || {})) {
      if (key === targetAction) continue;
      if (normalizeComboString(shortcuts[key]) === norm) {
        return key;
      }
    }
    return null;
  }

  function getActionLabel(action) {
    const item = SHORTCUT_META.find((m) => m.action === action);
    return item ? item.label : action;
  }

  function clampNumber(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function mergeSettings(saved, isMac) {
    const src = saved && typeof saved === 'object' ? saved : {};
    const defaults = getDefaultShortcuts(isMac);
    const mergedShortcuts = Object.assign({}, defaults);
    if (src.shortcuts && typeof src.shortcuts === 'object') {
      for (const key of Object.keys(defaults)) {
        if (typeof src.shortcuts[key] === 'string') {
          mergedShortcuts[key] = normalizeComboString(src.shortcuts[key]);
        }
      }
    }

    const explicitColors = src.colorsExplicit === true;
    const colors = explicitColors && Array.isArray(src.colors) && src.colors.length === 6
      ? src.colors.map((c, idx) => (typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c) ? c : DEFAULT_COLORS[idx]))
      : DEFAULT_COLORS.slice();

    const explicitTool = src.defaultToolExplicit === true;
    const resolvedDefaultTool = explicitTool
      ? (src.defaultTool === 'highlighter' ? 'highlighter' : 'pen')
      : 'pen';

    return {
      shortcuts: mergedShortcuts,
      colors,
      colorsExplicit: explicitColors,
      defaultTool: resolvedDefaultTool,
      defaultToolExplicit: explicitTool,
      highlighterSize: clampNumber(src.highlighterSize, 6, 64, DEFAULT_SETTINGS.highlighterSize),
      highlighterOpacity: clampNumber(src.highlighterOpacity, 0.12, 0.75, DEFAULT_SETTINGS.highlighterOpacity),
      penSize: clampNumber(src.penSize, 1, 24, DEFAULT_SETTINGS.penSize),
      penOpacity: clampNumber(src.penOpacity, 0.2, 1, DEFAULT_SETTINGS.penOpacity),
      eraserRadius: clampNumber(src.eraserRadius, 6, 40, DEFAULT_SETTINGS.eraserRadius),
      showToast: typeof src.showToast === 'boolean' ? src.showToast : DEFAULT_SETTINGS.showToast,
      persistPerPage: typeof src.persistPerPage === 'boolean' ? src.persistPerPage : DEFAULT_SETTINGS.persistPerPage,
      toolbarTheme: (src.toolbarTheme === 'dark' || src.toolbarTheme === 'light') ? src.toolbarTheme : 'auto'
    };
  }

  function isEditableTarget(target) {
    if (!target || typeof target !== 'object') return false;
    const el = target.nodeType === 1 ? target : target.parentElement;
    if (!el) return false;
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable) return true;
    if (typeof el.closest === 'function' && el.closest('[contenteditable="true"], [contenteditable=""], [role="textbox"]')) {
      return true;
    }
    return false;
  }

  const api = {
    STORAGE_KEY,
    PAGE_STORAGE_PREFIX,
    IS_MAC,
    detectMacPlatform,
    DEFAULT_COLORS,
    WIN_DEFAULT_SHORTCUTS,
    MAC_DEFAULT_SHORTCUTS,
    DEFAULT_SHORTCUTS,
    getDefaultShortcuts,
    SHORTCUT_META,
    DEFAULT_SETTINGS,
    normalizePrimaryKey,
    eventToCombo,
    normalizeComboString,
    hasModifierOrFunctionKey,
    formatComboForDisplay,
    findShortcutConflict,
    getReservedWarning,
    getActionLabel,
    mergeSettings,
    isEditableTarget
  };

  global.WebDoodleConfig = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
