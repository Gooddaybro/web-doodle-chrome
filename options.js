(function () {
  'use strict';

  const Config = window.WebDoodleConfig;
  let settings = Config.mergeSettings(null);
  let recordingAction = null;
  let statusTimer = null;

  const $ = (id) => document.getElementById(id);

  function setStatus(msg) {
    const bar = $('statusBar');
    bar.textContent = msg;
    if (statusTimer) clearTimeout(statusTimer);
    statusTimer = setTimeout(() => {
      bar.textContent = '';
    }, 2400);
  }

  function setConflict(msg) {
    $('conflictBanner').textContent = msg || '';
  }

  function persist(next, statusText) {
    settings = Config.mergeSettings(next);
    chrome.storage.local.set({ [Config.STORAGE_KEY]: settings }, () => {
      renderAll();
      if (statusText) setStatus(statusText);
    });
  }

  function renderShortcuts() {
    const container = $('shortcutGroups');
    container.replaceChildren();

    const groups = [];
    const map = new Map();
    for (const item of Config.SHORTCUT_META) {
      if (!map.has(item.group)) {
        map.set(item.group, []);
        groups.push(item.group);
      }
      map.get(item.group).push(item);
    }

    for (const groupName of groups) {
      const h = document.createElement('div');
      h.className = 'group-title';
      h.textContent = groupName;
      container.appendChild(h);

      for (const item of map.get(groupName)) {
        const row = document.createElement('div');
        row.className = 'sc-row';

        const meta = document.createElement('div');
        meta.className = 'sc-meta';
        const lbl = document.createElement('span');
        lbl.className = 'sc-label';
        lbl.textContent = item.label;
        const hnt = document.createElement('span');
        hnt.className = 'sc-hint';
        hnt.textContent = item.hint;
        meta.append(lbl, hnt);

        const ctrl = document.createElement('div');
        ctrl.className = 'sc-ctrl';

        const isRec = recordingAction === item.action;
        const keyBtn = document.createElement('button');
        keyBtn.className = 'key-btn' + (isRec ? ' is-recording' : '');
        keyBtn.textContent = isRec
          ? '请按键...'
          : Config.formatComboForDisplay(settings.shortcuts[item.action]);
        keyBtn.addEventListener('click', () => {
          setConflict('');
          recordingAction = isRec ? null : item.action;
          renderShortcuts();
        });

        const clearBtn = document.createElement('button');
        clearBtn.className = 'key-clear';
        clearBtn.textContent = '清除';
        clearBtn.addEventListener('click', () => {
          setConflict('');
          recordingAction = null;
          const next = JSON.parse(JSON.stringify(settings));
          next.shortcuts[item.action] = '';
          persist(next, `已清除「${item.label}」的快捷键`);
        });

        ctrl.appendChild(keyBtn);
        ctrl.appendChild(clearBtn);
        row.appendChild(meta);
        row.appendChild(ctrl);
        container.appendChild(row);
      }
    }
  }

  function renderPrefs() {
    $('defaultTool').value = settings.defaultTool;
    $('highlighterSize').value = String(settings.highlighterSize);
    $('highlighterSizeVal').textContent = settings.highlighterSize + 'px';
    $('highlighterOpacity').value = String(settings.highlighterOpacity);
    $('highlighterOpacityVal').textContent = Math.round(settings.highlighterOpacity * 100) + '%';
    $('penSize').value = String(settings.penSize);
    $('penSizeVal').textContent = settings.penSize + 'px';
    $('eraserRadius').value = String(settings.eraserRadius);
    $('eraserRadiusVal').textContent = settings.eraserRadius + 'px';
    $('toolbarTheme').value = settings.toolbarTheme;
    $('showToast').checked = settings.showToast;
    $('persistPerPage').checked = settings.persistPerPage;

    const pal = $('paletteRow');
    pal.replaceChildren();
    settings.colors.forEach((hex, idx) => {
      const inp = document.createElement('input');
      inp.type = 'color';
      inp.value = hex;
      inp.title = `预设颜色 ${idx + 1}`;
      inp.addEventListener('change', () => {
        const nextColors = settings.colors.slice();
        nextColors[idx] = inp.value;
        persist(Object.assign({}, settings, { colors: nextColors, colorsExplicit: true }), `已更新预设颜色 ${idx + 1}`);
      });
      pal.appendChild(inp);
    });
  }

  function renderAll() {
    renderShortcuts();
    renderPrefs();
  }

  function bindControls() {
    $('btnChromeShortcuts').addEventListener('click', () => {
      chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    });

    $('btnResetAll').addEventListener('click', () => {
      setConflict('');
      recordingAction = null;
      persist(Config.DEFAULT_SETTINGS, '已恢复全部默认快捷键与画笔设置');
    });

    $('btnClearSavedPages').addEventListener('click', () => {
      chrome.storage.local.get(null, (all) => {
        const keys = Object.keys(all || {}).filter((k) => k.startsWith(Config.PAGE_STORAGE_PREFIX));
        if (keys.length === 0) {
          setStatus('本地没有已缓存的页面涂鸦');
          return;
        }
        chrome.storage.local.remove(keys, () => {
          setStatus(`已清理 ${keys.length} 个页面的本地涂鸦缓存`);
        });
      });
    });

    $('defaultTool').addEventListener('change', (e) => {
      persist(Object.assign({}, settings, { defaultTool: e.target.value, defaultToolExplicit: true }), '已保存默认工具');
    });

    $('highlighterSize').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('highlighterSizeVal').textContent = v + 'px';
      persist(Object.assign({}, settings, { highlighterSize: v }));
    });

    $('highlighterOpacity').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('highlighterOpacityVal').textContent = Math.round(v * 100) + '%';
      persist(Object.assign({}, settings, { highlighterOpacity: v }));
    });

    $('penSize').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('penSizeVal').textContent = v + 'px';
      persist(Object.assign({}, settings, { penSize: v }));
    });

    $('eraserRadius').addEventListener('input', (e) => {
      const v = Number(e.target.value);
      $('eraserRadiusVal').textContent = v + 'px';
      persist(Object.assign({}, settings, { eraserRadius: v }));
    });

    $('toolbarTheme').addEventListener('change', (e) => {
      persist(Object.assign({}, settings, { toolbarTheme: e.target.value }), '已切换工具栏主题');
    });

    $('showToast').addEventListener('change', (e) => {
      persist(Object.assign({}, settings, { showToast: e.target.checked }), '已保存提示气泡设置');
    });

    $('persistPerPage').addEventListener('change', (e) => {
      persist(Object.assign({}, settings, { persistPerPage: e.target.checked }), '已保存页面涂鸦保留设置');
    });

    window.addEventListener('keydown', (e) => {
      if (!recordingAction) return;
      e.preventDefault();
      e.stopPropagation();

      if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey && recordingAction !== 'exit') {
        recordingAction = null;
        setConflict('');
        renderShortcuts();
        return;
      }

      const combo = Config.eventToCombo(e);
      if (!combo) return;

      const reservedWarn = Config.getReservedWarning(combo);
      if (reservedWarn) {
        setConflict(reservedWarn);
        return;
      }

      const conflict = Config.findShortcutConflict(settings.shortcuts, recordingAction, combo);
      if (conflict) {
        setConflict(`快捷键「${Config.formatComboForDisplay(combo)}」已被「${Config.getActionLabel(conflict)}」占用，请换一个组合或先清除原绑定。`);
        return;
      }

      const next = JSON.parse(JSON.stringify(settings));
      next.shortcuts[recordingAction] = combo;
      const label = Config.getActionLabel(recordingAction);
      recordingAction = null;
      setConflict('');
      persist(next, `已将「${label}」快捷键改为 ${Config.formatComboForDisplay(combo)}`);
    }, true);
  }

  chrome.storage.local.get([Config.STORAGE_KEY], (res) => {
    settings = Config.mergeSettings(res && res[Config.STORAGE_KEY]);
    bindControls();
    renderAll();
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[Config.STORAGE_KEY]) return;
    settings = Config.mergeSettings(changes[Config.STORAGE_KEY].newValue);
    renderAll();
  });
})();
