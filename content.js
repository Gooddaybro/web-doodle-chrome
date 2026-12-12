(function () {
  'use strict';

  if (window.__WEB_DOODLE_INITIALIZED__) return;
  window.__WEB_DOODLE_INITIALIZED__ = true;

  const Config = window.WebDoodleConfig;
  const Engine = window.WebDoodleEngine;
  if (!Config || !Engine) return;

  // ===================== 运行状态 =====================
  let settings = Config.mergeSettings(null);
  let active = false;            // 涂鸦模式是否开启（显示工具栏）
  let passthrough = false;       // 指针穿透模式（工具栏保持可见，鼠标点击穿透到网页）
  let strokesVisible = true;     // 笔迹是否可见
  let currentTool = settings.defaultTool; // 'pen' | 'highlighter' | 'eraser'
  let lastDrawTool = settings.defaultTool;
  let currentColorIndex = 0;
  let customColor = null;
  let highlighterSize = settings.highlighterSize;
  let penSize = settings.penSize;

  const history = new Engine.StrokeHistory(100);
  let strokeSeq = 1;

  // 绘制进行中状态
  let isPointerDown = false;
  let activePointerId = null;
  let activeStroke = null;
  let straightOrigin = null;
  let erasingIds = new Set();
  let erasedDuringDrag = []; // { stroke, index } 暂存，松手一次性写入撤销栈

  // DOM 引用（延迟挂载，平时零开销）
  let hostEl = null;
  let shadow = null;
  let canvas = null;
  let ctx = null;
  let toolbarEl = null;
  let cursorEl = null;
  let toastEl = null;
  let modalBackdropEl = null;

  let rafPending = false;
  let toastTimer = null;
  let recordingAction = null;
  let modalOpen = false;
  let activeModalTab = 'shortcuts';
  let lastRenderedModalTab = null;
  let isDraggingModalRange = false;
  let toolbarDragged = false;
  let pointerInsideUi = false;

  // 缓存当前已打开页面 URL，用于可选的本地持久化
  function getPageStorageKey() {
    return Config.PAGE_STORAGE_PREFIX + location.origin + location.pathname;
  }

  function getActiveColor() {
    return customColor || settings.colors[currentColorIndex] || Config.DEFAULT_COLORS[0];
  }

  function getActiveSize() {
    if (currentTool === 'highlighter') return highlighterSize;
    if (currentTool === 'pen') return penSize;
    return settings.eraserRadius;
  }

  function setActiveSize(val) {
    if (currentTool === 'highlighter') {
      highlighterSize = Math.min(64, Math.max(6, Math.round(val)));
    } else if (currentTool === 'pen') {
      penSize = Math.min(24, Math.max(1, Math.round(val)));
    } else {
      settings.eraserRadius = Math.min(40, Math.max(6, Math.round(val)));
    }
    syncToolbarUI();
    updateCursorAppearance();
  }

  // ===================== 设置读写 =====================
  function loadSettings() {
    return new Promise((resolve) => {
      if (!chrome || !chrome.storage || !chrome.storage.local) {
        resolve(settings);
        return;
      }
      chrome.storage.local.get([Config.STORAGE_KEY], (res) => {
        settings = Config.mergeSettings(res && res[Config.STORAGE_KEY]);
        highlighterSize = settings.highlighterSize;
        penSize = settings.penSize;
        currentTool = settings.defaultTool;
        lastDrawTool = settings.defaultTool;
        applyTheme();
        syncToolbarUI();
        updateCursorAppearance();
        resolve(settings);
      });
    });
  }

  function saveSettings(nextSettings, opts) {
    settings = Config.mergeSettings(nextSettings);
    if (chrome && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ [Config.STORAGE_KEY]: settings });
    }
    applyTheme();
    syncToolbarUI();
    if (modalOpen && !(opts && opts.skipModalRender)) renderSettingsModalContent();
  }

  function savePageStrokesIfNeeded() {
    if (!settings.persistPerPage || !chrome || !chrome.storage || !chrome.storage.local) return;
    const key = getPageStorageKey();
    if (history.strokes.length === 0) {
      chrome.storage.local.remove(key);
      return;
    }
    // 序列化为文档绝对坐标，确保刷新后稳定还原
    const serialized = history.strokes.map((s) => {
      let pts = s.points;
      if (s.anchorEl && s.anchorEl.isConnected) {
        const rect = s.anchorEl.getBoundingClientRect();
        const ox = rect.left - s.anchorEl.scrollLeft + window.scrollX;
        const oy = rect.top - s.anchorEl.scrollTop + window.scrollY;
        pts = s.points.map((p) => ({
          x: Math.round((p.x + ox) * 10) / 10,
          y: Math.round((p.y + oy) * 10) / 10
        }));
      } else {
        pts = s.points.map((p) => ({
          x: Math.round(p.x * 10) / 10,
          y: Math.round(p.y * 10) / 10
        }));
      }
      return {
        id: s.id,
        tool: s.tool,
        color: s.color,
        size: s.size,
        opacity: s.opacity,
        points: pts
      };
    });
    chrome.storage.local.set({ [key]: serialized });
  }

  function restorePageStrokesIfNeeded() {
    if (!settings.persistPerPage || !chrome || !chrome.storage || !chrome.storage.local) return;
    const key = getPageStorageKey();
    chrome.storage.local.get([key], (res) => {
      const saved = res && res[key];
      if (!Array.isArray(saved) || saved.length === 0) return;
      ensureMounted();
      const restored = saved.map((s) => ({
        id: s.id || 's_' + (strokeSeq++),
        tool: s.tool || 'highlighter',
        color: s.color || Config.DEFAULT_COLORS[0],
        size: Number(s.size) || 18,
        opacity: Number(s.opacity) || 0.38,
        points: Array.isArray(s.points) ? s.points : [],
        anchorEl: null,
        bounds: Engine.computeBounds(s.points || [], 0)
      }));
      history.loadInitial(restored);
      resizeCanvas();
      scheduleRender();
    });
  }

  // ===================== 滚动容器探测与坐标换算 =====================
  function isScrollableContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === document.documentElement || el === document.body) return false;
    const style = window.getComputedStyle(el);
    const oy = style.overflowY;
    const ox = style.overflowX;
    const canY = (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 2;
    const canX = (ox === 'auto' || ox === 'scroll' || ox === 'overlay') && el.scrollWidth > el.clientWidth + 2;
    return canY || canX;
  }

  function elementsUnderPoint(clientX, clientY) {
    if (!canvas) return document.elementsFromPoint(clientX, clientY);
    const prev = canvas.style.pointerEvents;
    canvas.style.pointerEvents = 'none';
    const list = document.elementsFromPoint(clientX, clientY);
    canvas.style.pointerEvents = prev;
    return list;
  }

  function findScrollAnchorAt(clientX, clientY) {
    const stack = elementsUnderPoint(clientX, clientY);
    for (let i = 0; i < stack.length; i++) {
      const node = stack[i];
      if (!node || node === hostEl) continue;
      let cur = node;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (isScrollableContainer(cur)) return cur;
        cur = cur.parentElement;
      }
      break;
    }
    return null;
  }

  function clientToAnchor(clientX, clientY, anchorEl) {
    if (anchorEl && anchorEl.isConnected) {
      const rect = anchorEl.getBoundingClientRect();
      return {
        x: clientX - rect.left + anchorEl.scrollLeft,
        y: clientY - rect.top + anchorEl.scrollTop
      };
    }
    return {
      x: clientX + window.scrollX,
      y: clientY + window.scrollY
    };
  }

  // ===================== 画布渲染 =====================
  function resizeCanvas() {
    if (!canvas || !ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function renderNow() {
    rafPending = false;
    if (!canvas || !ctx) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    ctx.clearRect(0, 0, w, h);

    if (!strokesVisible) return;

    const allStrokes = activeStroke
      ? history.strokes.concat([activeStroke])
      : history.strokes;

    if (allStrokes.length === 0) return;

    const sx = window.scrollX;
    const sy = window.scrollY;

    for (let i = 0; i < allStrokes.length; i++) {
      const s = allStrokes[i];
      if (erasingIds.has(s.id)) continue;

      const pad = s.size * 0.6 + 4;
      const b = s.bounds || Engine.computeBounds(s.points, 0);

      if (s.anchorEl) {
        if (!s.anchorEl.isConnected) continue;
        const rect = s.anchorEl.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (rect.right < 0 || rect.left > w || rect.bottom < 0 || rect.top > h) continue;

        const tx = rect.left - s.anchorEl.scrollLeft;
        const ty = rect.top - s.anchorEl.scrollTop;

        const vMinX = b.minX + tx - pad;
        const vMaxX = b.maxX + tx + pad;
        const vMinY = b.minY + ty - pad;
        const vMaxY = b.maxY + ty + pad;

        if (vMaxX < Math.max(0, rect.left) || vMinX > Math.min(w, rect.right) ||
            vMaxY < Math.max(0, rect.top) || vMinY > Math.min(h, rect.bottom)) {
          continue;
        }

        ctx.save();
        ctx.beginPath();
        ctx.rect(rect.left, rect.top, rect.width, rect.height);
        ctx.clip();
        ctx.translate(tx, ty);
        Engine.drawSmoothStroke(ctx, s);
        ctx.restore();
      } else {
        if (b.maxX + pad < sx || b.minX - pad > sx + w ||
            b.maxY + pad < sy || b.minY - pad > sy + h) {
          continue;
        }
        ctx.save();
        ctx.translate(-sx, -sy);
        Engine.drawSmoothStroke(ctx, s);
        ctx.restore();
      }
    }
  }

  function scheduleRender() {
    if (!canvas) return;
    if (!rafPending) {
      rafPending = true;
      window.requestAnimationFrame(renderNow);
    }
  }

  // ===================== 提示气泡 =====================
  function showToast(text) {
    if (!settings.showToast) return;
    ensureMounted();
    toastEl.textContent = text;
    toastEl.classList.add('is-visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastEl) toastEl.classList.remove('is-visible');
    }, 1500);
  }

  // ===================== 自定义画笔光标 =====================
  function updateCursorAppearance() {
    if (!cursorEl) return;
    if (!active || passthrough || modalOpen || pointerInsideUi) {
      cursorEl.style.display = 'none';
      return;
    }

    if (currentTool === 'eraser') {
      const d = settings.eraserRadius * 2;
      cursorEl.style.width = d + 'px';
      cursorEl.style.height = d + 'px';
      cursorEl.style.background = 'rgba(239, 68, 68, 0.12)';
      cursorEl.style.border = '1.5px dashed rgba(239, 68, 68, 0.9)';
      cursorEl.style.boxShadow = '0 0 0 1px rgba(255,255,255,0.6)';
    } else if (currentTool === 'highlighter') {
      const d = Math.max(8, highlighterSize);
      cursorEl.style.width = d + 'px';
      cursorEl.style.height = d + 'px';
      cursorEl.style.background = hexToRgba(getActiveColor(), Math.min(0.55, settings.highlighterOpacity + 0.1));
      cursorEl.style.border = '1.5px solid ' + getActiveColor();
      cursorEl.style.boxShadow = '0 0 0 1px rgba(0,0,0,0.35)';
    } else {
      const d = Math.max(6, penSize + 2);
      cursorEl.style.width = d + 'px';
      cursorEl.style.height = d + 'px';
      cursorEl.style.background = getActiveColor();
      cursorEl.style.border = '1.5px solid #ffffff';
      cursorEl.style.boxShadow = '0 0 0 1px rgba(0,0,0,0.55)';
    }
  }

  function hexToRgba(hex, alpha) {
    const clean = (hex || '#ffe636').replace('#', '');
    if (clean.length !== 6) return `rgba(255, 230, 54, ${alpha})`;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function moveCursor(clientX, clientY) {
    if (!cursorEl) return;
    if (!active || passthrough || modalOpen || pointerInsideUi) {
      cursorEl.style.display = 'none';
      return;
    }
    cursorEl.style.display = 'block';
    cursorEl.style.transform = `translate3d(${clientX}px, ${clientY}px, 0) translate(-50%, -50%)`;
  }

  // ===================== 绘制与擦除交互 =====================
  function updateCanvasInteractivity() {
    if (!canvas) return;
    const interactive = active && !passthrough && !modalOpen;
    canvas.style.pointerEvents = interactive ? 'auto' : 'none';
    canvas.style.cursor = interactive ? 'none' : 'default';
    if (!interactive && cursorEl) {
      cursorEl.style.display = 'none';
    } else {
      updateCursorAppearance();
    }
  }

  function eraseAtClientPoint(clientX, clientY) {
    let changed = false;
    const r = settings.eraserRadius;
    for (let i = 0; i < history.strokes.length; i++) {
      const s = history.strokes[i];
      if (erasingIds.has(s.id)) continue;
      if (s.anchorEl && !s.anchorEl.isConnected) continue;
      const pt = clientToAnchor(clientX, clientY, s.anchorEl);
      if (Engine.hitTestStroke(s, pt.x, pt.y, r)) {
        erasingIds.add(s.id);
        erasedDuringDrag.push(s.id);
        changed = true;
      }
    }
    if (changed) scheduleRender();
  }

  function onCanvasPointerDown(e) {
    if (!active || passthrough || modalOpen) return;
    if (e.button !== 0) return;

    e.preventDefault();
    e.stopPropagation();

    isPointerDown = true;
    activePointerId = e.pointerId;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch (_err) {}

    if (!strokesVisible) {
      strokesVisible = true;
      syncToolbarUI();
    }

    if (currentTool === 'eraser') {
      erasingIds.clear();
      erasedDuringDrag = [];
      eraseAtClientPoint(e.clientX, e.clientY);
      return;
    }

    const anchorEl = findScrollAnchorAt(e.clientX, e.clientY);
    const pt = clientToAnchor(e.clientX, e.clientY, anchorEl);
    straightOrigin = pt;

    activeStroke = {
      id: 's_' + Date.now().toString(36) + '_' + (strokeSeq++),
      tool: currentTool,
      color: getActiveColor(),
      size: currentTool === 'highlighter' ? highlighterSize : penSize,
      opacity: currentTool === 'highlighter' ? settings.highlighterOpacity : settings.penOpacity,
      points: [pt],
      anchorEl,
      bounds: Engine.computeBounds([pt], 0)
    };
    scheduleRender();
  }

  function onCanvasPointerMove(e) {
    moveCursor(e.clientX, e.clientY);
    if (!isPointerDown || e.pointerId !== activePointerId) return;

    e.preventDefault();

    if (currentTool === 'eraser') {
      eraseAtClientPoint(e.clientX, e.clientY);
      return;
    }

    if (!activeStroke) return;
    const rawPt = clientToAnchor(e.clientX, e.clientY, activeStroke.anchorEl);

    if (e.shiftKey && straightOrigin) {
      const snapped = Engine.snapStraightLine(straightOrigin, rawPt);
      activeStroke.points = [straightOrigin, snapped];
      activeStroke.bounds = Engine.computeBounds(activeStroke.points, 0);
      scheduleRender();
      return;
    }

    if (Engine.shouldAppendPoint(activeStroke.points, rawPt.x, rawPt.y, 1.5)) {
      activeStroke.points.push(rawPt);
      const b = activeStroke.bounds;
      if (rawPt.x < b.minX) b.minX = rawPt.x;
      if (rawPt.y < b.minY) b.minY = rawPt.y;
      if (rawPt.x > b.maxX) b.maxX = rawPt.x;
      if (rawPt.y > b.maxY) b.maxY = rawPt.y;
      scheduleRender();
    }
  }

  function finishPointerInteraction(e) {
    if (!isPointerDown) return;
    if (e && activePointerId !== null && e.pointerId !== activePointerId) return;

    isPointerDown = false;
    activePointerId = null;

    if (currentTool === 'eraser') {
      if (erasedDuringDrag.length > 0) {
        const idsToRemove = erasedDuringDrag.slice();
        erasingIds.clear();
        erasedDuringDrag = [];
        history.removeStrokesByIds(idsToRemove);
        syncToolbarUI();
        scheduleRender();
        savePageStrokesIfNeeded();
      } else {
        erasingIds.clear();
      }
      return;
    }

    if (activeStroke) {
      activeStroke.bounds = Engine.computeBounds(activeStroke.points, 0);
      history.addStroke(activeStroke);
      activeStroke = null;
      straightOrigin = null;
      syncToolbarUI();
      scheduleRender();
      savePageStrokesIfNeeded();
    }
  }

  // 绘制模式下滚轮照常滚动网页（支持主文档与 ChatGPT/Notion 等内部滚动容器）
  function onCanvasWheel(e) {
    if (!active || passthrough || modalOpen) return;
    if (e.ctrlKey || (Config.IS_MAC && e.metaKey)) return; // 保留浏览器缩放与 macOS Command 组合滚轮

    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 40;
      dy *= 40;
    } else if (e.deltaMode === 2) {
      dx *= window.innerWidth;
      dy *= window.innerHeight;
    }

    const stack = elementsUnderPoint(e.clientX, e.clientY);
    let scrolled = false;

    for (let i = 0; i < stack.length; i++) {
      const node = stack[i];
      if (!node || node === hostEl) continue;
      let cur = node;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (isScrollableContainer(cur)) {
          const canScrollDown = dy > 0 && cur.scrollTop + cur.clientHeight < cur.scrollHeight - 1;
          const canScrollUp = dy < 0 && cur.scrollTop > 0;
          const canScrollRight = dx > 0 && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1;
          const canScrollLeft = dx < 0 && cur.scrollLeft > 0;
          if (canScrollDown || canScrollUp || canScrollRight || canScrollLeft) {
            cur.scrollBy({ left: dx, top: dy, behavior: 'instant' });
            scrolled = true;
            break;
          }
        }
        cur = cur.parentElement;
      }
      if (scrolled) break;
    }

    if (!scrolled) {
      window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    }
    e.preventDefault();
    scheduleRender();
  }

  // ===================== 核心动作（按钮 & 快捷键共用） =====================
  function notifyStateToBackground() {
    if (chrome && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({ type: 'WEB_DOODLE_STATE', active }, () => {
          void chrome.runtime.lastError;
        });
      } catch (_err) {}
    }
  }

  function enterDrawingMode() {
    ensureMounted();
    resizeCanvas();
    active = true;
    passthrough = false;
    if (!strokesVisible) strokesVisible = true;
    // 移出网页输入框焦点，防止单键快捷键被吞进文本框
    if (document.activeElement && Config.isEditableTarget(document.activeElement)) {
      try { document.activeElement.blur(); } catch (_err) {}
    }
    toolbarEl.classList.add('is-open');
    updateCanvasInteractivity();
    syncToolbarUI();
    scheduleRender();
    notifyStateToBackground();
    const toolName = currentTool === 'highlighter' ? '荧光笔' : currentTool === 'pen' ? '画笔' : '橡皮擦';
    showToast(`涂鸦已开启 · ${toolName}（按 ${Config.formatComboForDisplay(settings.shortcuts.exit)} 退出）`);
  }

  function exitDrawingMode(silent) {
    if (!active) return;
    finishPointerInteraction();
    closeSettingsModal();
    active = false;
    passthrough = false;
    if (toolbarEl) toolbarEl.classList.remove('is-open');
    updateCanvasInteractivity();
    scheduleRender();
    notifyStateToBackground();
    if (!silent) {
      showToast(history.strokes.length > 0 ? '已退出涂鸦（笔迹已保留在页面上）' : '已退出涂鸦模式');
    }
  }

  function toggleDrawingMode() {
    if (active) exitDrawingMode(false);
    else enterDrawingMode();
  }

  function selectTool(tool) {
    currentTool = tool;
    if (tool === 'highlighter' || tool === 'pen') {
      lastDrawTool = tool;
    }
    if (passthrough) {
      passthrough = false;
      updateCanvasInteractivity();
    }
    syncToolbarUI();
    updateCursorAppearance();
    const labelMap = { highlighter: '荧光笔', pen: '画笔', eraser: '橡皮擦' };
    showToast(`工具：${labelMap[tool] || tool}`);
  }

  function togglePassthrough() {
    if (!active) return;
    passthrough = !passthrough;
    updateCanvasInteractivity();
    syncToolbarUI();
    showToast(passthrough ? '指针穿透已开启（可正常点击/选字）' : '已恢复涂鸦');
  }

  function toggleStrokesVisibility() {
    if (!hostEl && history.strokes.length === 0) return;
    ensureMounted();
    strokesVisible = !strokesVisible;
    syncToolbarUI();
    scheduleRender();
    showToast(strokesVisible ? '已显示涂鸦笔迹' : '已隐藏涂鸦笔迹');
  }

  function doUndo() {
    if (history.undo()) {
      syncToolbarUI();
      scheduleRender();
      savePageStrokesIfNeeded();
      showToast('已撤销');
    }
  }

  function doRedo() {
    if (history.redo()) {
      syncToolbarUI();
      scheduleRender();
      savePageStrokesIfNeeded();
      showToast('已重做');
    }
  }

  function doClear() {
    if (history.clearAll()) {
      syncToolbarUI();
      scheduleRender();
      savePageStrokesIfNeeded();
      showToast(`已清空涂鸦（按 ${Config.formatComboForDisplay(settings.shortcuts.undo)} 可撤销）`);
    } else {
      showToast('当前页面没有可清空的涂鸦');
    }
  }

  function selectColorByIndex(idx) {
    if (idx < 0 || idx >= settings.colors.length) return;
    currentColorIndex = idx;
    customColor = null;
    if (currentTool === 'eraser') {
      currentTool = lastDrawTool;
    }
    if (passthrough) {
      passthrough = false;
      updateCanvasInteractivity();
    }
    syncToolbarUI();
    updateCursorAppearance();
    showToast(`已切换颜色 ${idx + 1}`);
  }

  function selectNextColor() {
    const nextIdx = (currentColorIndex + 1) % settings.colors.length;
    selectColorByIndex(nextIdx);
  }

  function adjustSize(delta) {
    const step = currentTool === 'highlighter' ? 4 : currentTool === 'pen' ? 1 : 3;
    setActiveSize(getActiveSize() + delta * step);
    showToast(`粗细：${getActiveSize()}px`);
  }

  function executeAction(action) {
    switch (action) {
      case 'toggle': toggleDrawingMode(); break;
      case 'exit': exitDrawingMode(false); break;
      case 'passthrough': togglePassthrough(); break;
      case 'toggleVisibility': toggleStrokesVisibility(); break;
      case 'highlighter': selectTool('highlighter'); break;
      case 'pen': selectTool('pen'); break;
      case 'eraser': selectTool('eraser'); break;
      case 'sizeUp': adjustSize(1); break;
      case 'sizeDown': adjustSize(-1); break;
      case 'undo': doUndo(); break;
      case 'redo': doRedo(); break;
      case 'clear': doClear(); break;
      case 'nextColor': selectNextColor(); break;
      case 'color1': selectColorByIndex(0); break;
      case 'color2': selectColorByIndex(1); break;
      case 'color3': selectColorByIndex(2); break;
      case 'color4': selectColorByIndex(3); break;
      case 'color5': selectColorByIndex(4); break;
      case 'color6': selectColorByIndex(5); break;
      default: break;
    }
  }

  // ===================== 键盘快捷键分发 =====================
  function onGlobalKeyDown(e) {
    // 设置弹窗打开时，交给弹窗内部录制器处理
    if (modalOpen) {
      handleModalKeyDown(e);
      return;
    }

    const combo = Config.eventToCombo(e);
    if (!combo) return;

    const sc = settings.shortcuts;
    const inEditable = Config.isEditableTarget(e.target);

    // 1. 始终可用的全局开关 / 显示隐藏
    if (sc.toggle && combo === sc.toggle) {
      if (!inEditable || Config.hasModifierOrFunctionKey(combo)) {
        e.preventDefault();
        e.stopPropagation();
        toggleDrawingMode();
        return;
      }
    }

    if (sc.toggleVisibility && combo === sc.toggleVisibility) {
      if (history.strokes.length > 0 || active) {
        if (!inEditable || Config.hasModifierOrFunctionKey(combo)) {
          e.preventDefault();
          e.stopPropagation();
          toggleStrokesVisibility();
          return;
        }
      }
    }

    // 2. 非涂鸦模式下不拦截其他按键
    if (!active) return;

    // 3. 指针穿透模式且正在输入框打字：只允许带修饰键/Esc 的退出或穿透快捷键
    if (passthrough && inEditable) {
      if (sc.exit && combo === sc.exit) {
        e.preventDefault();
        e.stopPropagation();
        exitDrawingMode(false);
      } else if (sc.passthrough && combo === sc.passthrough && Config.hasModifierOrFunctionKey(combo)) {
        e.preventDefault();
        e.stopPropagation();
        togglePassthrough();
      }
      return;
    }

    // 4. 涂鸦模式下匹配所有自定义快捷键
    const orderedActions = [
      'exit', 'passthrough',
      'highlighter', 'pen', 'eraser',
      'undo', 'redo', 'clear',
      'sizeUp', 'sizeDown',
      'nextColor', 'color1', 'color2', 'color3', 'color4', 'color5', 'color6'
    ];

    for (let i = 0; i < orderedActions.length; i++) {
      const action = orderedActions[i];
      if (sc[action] && combo === sc[action]) {
        e.preventDefault();
        e.stopPropagation();
        executeAction(action);
        return;
      }
    }
  }

  // ===================== Shadow DOM 界面构建（纯 DOM，兼容严格 Trusted Types CSP） =====================
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const ICON_SPECS = {
    grip: {
      viewBox: '0 0 16 16',
      stroke: false,
      shapes: [
        ['circle', { cx: '5.5', cy: '4', r: '1.2' }],
        ['circle', { cx: '10.5', cy: '4', r: '1.2' }],
        ['circle', { cx: '5.5', cy: '8', r: '1.2' }],
        ['circle', { cx: '10.5', cy: '8', r: '1.2' }],
        ['circle', { cx: '5.5', cy: '12', r: '1.2' }],
        ['circle', { cx: '10.5', cy: '12', r: '1.2' }]
      ]
    },
    highlighter: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'm9 11-6 6v3h9l3-3' }],
        ['path', { d: 'm22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4' }]
      ]
    },
    pen: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z' }]
      ]
    },
    eraser: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'm7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21' }],
        ['path', { d: 'M22 21H7' }],
        ['path', { d: 'm5 11 9 9' }]
      ]
    },
    pointer: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'm4 4 7.07 17 2.51-7.39L21 11.07z' }]
      ]
    },
    undo: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'M3 7v6h6' }],
        ['path', { d: 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13' }]
      ]
    },
    redo: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'M21 7v6h-6' }],
        ['path', { d: 'M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7' }]
      ]
    },
    eye: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z' }],
        ['circle', { cx: '12', cy: '12', r: '3' }]
      ]
    },
    eyeOff: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'M9.88 9.88a3 3 0 1 0 4.24 4.24' }],
        ['path', { d: 'M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68' }],
        ['path', { d: 'M6.61 6.61A13.53 13.53 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61' }],
        ['line', { x1: '2', x2: '22', y1: '2', y2: '22' }]
      ]
    },
    trash: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['path', { d: 'M3 6h18' }],
        ['path', { d: 'M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6' }],
        ['path', { d: 'M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2' }]
      ]
    },
    settings: {
      viewBox: '0 0 24 24',
      stroke: true,
      shapes: [
        ['circle', { cx: '12', cy: '12', r: '3' }],
        ['path', { d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z' }]
      ]
    },
    close: {
      viewBox: '0 0 24 24',
      stroke: true,
      strokeWidth: '2.2',
      shapes: [
        ['path', { d: 'M18 6 6 18M6 6l12 12' }]
      ]
    }
  };

  function createIconEl(name) {
    const spec = ICON_SPECS[name];
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', spec.viewBox);
    if (spec.stroke) {
      svg.setAttribute('fill', 'none');
      svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', spec.strokeWidth || '2');
      svg.setAttribute('stroke-linecap', 'round');
      svg.setAttribute('stroke-linejoin', 'round');
    }
    for (const [tag, attrs] of spec.shapes) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const k of Object.keys(attrs)) {
        node.setAttribute(k, attrs[k]);
      }
      svg.appendChild(node);
    }
    return svg;
  }

  function makeBtn(iconName, attrs, extraClass) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'wd-btn' + (extraClass ? ' ' + extraClass : '');
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        btn.setAttribute(k, attrs[k]);
      }
    }
    if (iconName) btn.appendChild(createIconEl(iconName));
    return btn;
  }

  function makeDivider() {
    const div = document.createElement('span');
    div.className = 'wd-divider';
    return div;
  }

  function getShadowStyles() {
    return `
      :host {
        all: initial;
        font-family: "Microsoft YaHei", "PingFang SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        --wd-bg: rgba(24, 27, 36, 0.88);
        --wd-bg-solid: #1b1f2a;
        --wd-surface: rgba(255, 255, 255, 0.08);
        --wd-surface-hover: rgba(255, 255, 255, 0.14);
        --wd-border: rgba(255, 255, 255, 0.14);
        --wd-text: #f3f5fa;
        --wd-muted: #9aa3b8;
        --wd-accent: #facc15;
        --wd-accent-bg: rgba(250, 204, 21, 0.2);
        --wd-danger: #f87171;
        --wd-shadow: 0 10px 30px rgba(0, 0, 0, 0.34);
      }
      :host([data-theme="light"]) {
        --wd-bg: rgba(255, 255, 255, 0.92);
        --wd-bg-solid: #ffffff;
        --wd-surface: rgba(15, 23, 42, 0.06);
        --wd-surface-hover: rgba(15, 23, 42, 0.11);
        --wd-border: rgba(15, 23, 42, 0.12);
        --wd-text: #1e293b;
        --wd-muted: #64748b;
        --wd-accent: #ca8a04;
        --wd-accent-bg: rgba(250, 204, 21, 0.26);
        --wd-danger: #dc2626;
        --wd-shadow: 0 10px 30px rgba(15, 23, 42, 0.16);
      }
      * { box-sizing: border-box; }

      .wd-canvas {
        position: fixed;
        inset: 0;
        z-index: 2147483640;
        pointer-events: none;
        touch-action: none;
      }

      .wd-cursor {
        position: fixed;
        top: 0;
        left: 0;
        z-index: 2147483641;
        border-radius: 999px;
        pointer-events: none;
        display: none;
        will-change: transform;
      }

      .wd-toolbar {
        position: fixed;
        top: 16px;
        left: 50%;
        transform: translateX(-50%) translateY(-10px);
        z-index: 2147483645;
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 6px 10px;
        border-radius: 14px;
        background: var(--wd-bg);
        border: 1px solid var(--wd-border);
        box-shadow: var(--wd-shadow);
        backdrop-filter: blur(14px);
        -webkit-backdrop-filter: blur(14px);
        color: var(--wd-text);
        user-select: none;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.16s ease, transform 0.16s ease;
        max-width: calc(100vw - 24px);
        flex-wrap: nowrap;
      }
      .wd-toolbar.is-open {
        opacity: 1;
        pointer-events: auto;
        transform: translateX(-50%) translateY(0);
      }
      .wd-toolbar.is-dragged {
        transform: none;
      }

      .wd-grip {
        width: 18px;
        height: 28px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        color: var(--wd-muted);
        cursor: grab;
        border-radius: 6px;
        flex-shrink: 0;
      }
      .wd-grip:active { cursor: grabbing; }
      .wd-grip svg { width: 14px; height: 14px; fill: currentColor; }

      .wd-divider {
        width: 1px;
        height: 20px;
        background: var(--wd-border);
        margin: 0 3px;
        flex-shrink: 0;
      }

      .wd-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--wd-text);
        width: 32px;
        height: 32px;
        border-radius: 8px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
        position: relative;
        transition: background 0.12s ease, color 0.12s ease, opacity 0.12s ease;
        flex-shrink: 0;
      }
      .wd-btn svg { width: 17px; height: 17px; }
      .wd-btn:hover { background: var(--wd-surface-hover); }
      .wd-btn.is-active {
        background: var(--wd-accent-bg);
        color: var(--wd-accent);
      }
      .wd-btn.is-danger:hover {
        background: rgba(239, 68, 68, 0.18);
        color: var(--wd-danger);
      }
      .wd-btn:disabled {
        opacity: 0.35;
        cursor: default;
      }
      .wd-btn:disabled:hover { background: transparent; }

      .wd-colors {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        padding: 0 2px;
      }
      .wd-swatch {
        width: 18px;
        height: 18px;
        border-radius: 999px;
        border: 2px solid rgba(255, 255, 255, 0.25);
        cursor: pointer;
        padding: 0;
        transition: transform 0.12s ease, box-shadow 0.12s ease;
        flex-shrink: 0;
      }
      :host([data-theme="light"]) .wd-swatch {
        border-color: rgba(15, 23, 42, 0.16);
      }
      .wd-swatch:hover { transform: scale(1.14); }
      .wd-swatch.is-active {
        transform: scale(1.16);
        box-shadow: 0 0 0 2px var(--wd-bg-solid), 0 0 0 4px var(--wd-text);
      }

      .wd-color-picker-wrap {
        position: relative;
        width: 20px;
        height: 20px;
        border-radius: 999px;
        overflow: hidden;
        border: 1.5px dashed var(--wd-muted);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        font-size: 13px;
        line-height: 1;
        color: var(--wd-muted);
        flex-shrink: 0;
      }
      .wd-color-picker-wrap input {
        position: absolute;
        inset: -4px;
        opacity: 0;
        cursor: pointer;
        width: 28px;
        height: 28px;
      }

      .wd-size-wrap {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 0 4px;
        flex-shrink: 0;
      }
      .wd-size-slider {
        width: 66px;
        height: 4px;
        accent-color: var(--wd-accent);
        cursor: pointer;
      }
      .wd-size-val {
        font-size: 11px;
        color: var(--wd-muted);
        min-width: 28px;
        text-align: right;
        font-variant-numeric: tabular-nums;
      }

      .wd-toast {
        position: fixed;
        bottom: 24px;
        left: 50%;
        transform: translateX(-50%) translateY(8px);
        z-index: 2147483647;
        padding: 7px 14px;
        border-radius: 999px;
        background: var(--wd-bg);
        color: var(--wd-text);
        border: 1px solid var(--wd-border);
        box-shadow: var(--wd-shadow);
        backdrop-filter: blur(12px);
        font-size: 12.5px;
        letter-spacing: 0.2px;
        pointer-events: none;
        opacity: 0;
        transition: opacity 0.16s ease, transform 0.16s ease;
      }
      .wd-toast.is-visible {
        opacity: 1;
        transform: translateX(-50%) translateY(0);
      }

      /* ========== 页内设置弹窗 ========== */
      .wd-modal-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483646;
        background: rgba(0, 0, 0, 0.45);
        backdrop-filter: blur(3px);
        display: none;
        align-items: center;
        justify-content: center;
        padding: 16px;
        pointer-events: none;
      }
      .wd-modal-backdrop.is-open {
        display: flex;
        pointer-events: auto;
      }

      .wd-modal {
        width: min(600px, 100%);
        max-height: min(82vh, 720px);
        background: var(--wd-bg-solid);
        color: var(--wd-text);
        border: 1px solid var(--wd-border);
        border-radius: 16px;
        box-shadow: var(--wd-shadow);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        pointer-events: auto;
      }
      .wd-modal-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 14px 18px;
        border-bottom: 1px solid var(--wd-border);
      }
      .wd-modal-title {
        font-size: 15px;
        font-weight: 600;
      }
      .wd-tabs {
        display: flex;
        gap: 6px;
        padding: 10px 18px 0;
        border-bottom: 1px solid var(--wd-border);
      }
      .wd-tab {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--wd-muted);
        font-size: 13px;
        font-weight: 500;
        padding: 8px 12px;
        border-bottom: 2px solid transparent;
        cursor: pointer;
      }
      .wd-tab.is-active {
        color: var(--wd-accent);
        border-bottom-color: var(--wd-accent);
      }
      .wd-modal-body {
        padding: 14px 18px 18px;
        overflow-y: auto;
        overscroll-behavior: contain;
        flex: 1;
      }
      .wd-group-title {
        font-size: 12px;
        font-weight: 600;
        color: var(--wd-muted);
        margin: 14px 0 8px;
      }
      .wd-group-title:first-child { margin-top: 2px; }

      .wd-sc-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 7px 10px;
        border-radius: 9px;
        background: var(--wd-surface);
        margin-bottom: 6px;
      }
      .wd-sc-info {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .wd-sc-label { font-size: 13px; font-weight: 500; }
      .wd-sc-hint { font-size: 11px; color: var(--wd-muted); }

      .wd-sc-actions {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .wd-key-btn {
        appearance: none;
        min-width: 96px;
        height: 28px;
        padding: 0 10px;
        border-radius: 7px;
        border: 1px solid var(--wd-border);
        background: var(--wd-bg-solid);
        color: var(--wd-text);
        font-size: 12px;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        cursor: pointer;
        transition: border-color 0.12s ease, background 0.12s ease;
      }
      .wd-key-btn:hover { border-color: var(--wd-accent); }
      .wd-key-btn.is-recording {
        border-color: var(--wd-accent);
        background: var(--wd-accent-bg);
        color: var(--wd-accent);
      }
      .wd-key-clear {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--wd-muted);
        cursor: pointer;
        font-size: 12px;
        padding: 4px 6px;
        border-radius: 6px;
      }
      .wd-key-clear:hover {
        background: var(--wd-surface-hover);
        color: var(--wd-danger);
      }

      .wd-pref-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 10px 12px;
        border-radius: 9px;
        background: var(--wd-surface);
        margin-bottom: 8px;
        font-size: 13px;
      }
      .wd-pref-ctrl {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .wd-palette-edit {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .wd-palette-edit input[type="color"] {
        width: 28px;
        height: 28px;
        border: 1px solid var(--wd-border);
        border-radius: 7px;
        background: transparent;
        cursor: pointer;
        padding: 2px;
      }

      .wd-modal-footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 12px 18px;
        border-top: 1px solid var(--wd-border);
        flex-wrap: wrap;
      }
      .wd-pill-btn {
        appearance: none;
        border: 1px solid var(--wd-border);
        background: var(--wd-surface);
        color: var(--wd-text);
        border-radius: 8px;
        padding: 6px 12px;
        font-size: 12.5px;
        cursor: pointer;
      }
      .wd-pill-btn:hover { background: var(--wd-surface-hover); }
      .wd-pill-btn.is-primary {
        background: var(--wd-accent);
        color: #111827;
        border-color: transparent;
        font-weight: 600;
      }
      .wd-conflict-tip {
        font-size: 12px;
        color: var(--wd-danger);
        margin-bottom: 8px;
        min-height: 16px;
      }
      select.wd-select {
        background: var(--wd-bg-solid);
        color: var(--wd-text);
        border: 1px solid var(--wd-border);
        border-radius: 7px;
        padding: 4px 8px;
        font-size: 12.5px;
      }
    `;
  }

  function applyTheme() {
    if (!hostEl) return;
    let theme = settings.toolbarTheme;
    if (theme === 'auto') {
      const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      theme = dark ? 'dark' : 'light';
    }
    hostEl.setAttribute('data-theme', theme);
  }

  function ensureMounted() {
    if (hostEl && hostEl.isConnected) return;

    // 清理扩展重载前可能残留的旧宿主节点
    const stale = document.getElementById('web-doodle-extension-host');
    if (stale) stale.remove();

    hostEl = document.createElement('div');
    hostEl.id = 'web-doodle-extension-host';
    hostEl.style.cssText = 'position:fixed!important;inset:0!important;width:0!important;height:0!important;overflow:visible!important;z-index:2147483647!important;pointer-events:none!important;display:block!important;opacity:1!important;visibility:visible!important;';
    shadow = hostEl.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = getShadowStyles();
    shadow.appendChild(styleEl);

    // 1. 全屏视口画布（按需绘制文档/容器坐标矢量笔迹）
    canvas = document.createElement('canvas');
    canvas.className = 'wd-canvas';
    ctx = canvas.getContext('2d');
    shadow.appendChild(canvas);

    // 2. 自定义笔刷光标
    cursorEl = document.createElement('div');
    cursorEl.className = 'wd-cursor';
    shadow.appendChild(cursorEl);

    // 3. 极简浮动工具栏（纯 DOM 创建，零 innerHTML）
    toolbarEl = document.createElement('div');
    toolbarEl.className = 'wd-toolbar';

    const gripEl = document.createElement('span');
    gripEl.className = 'wd-grip';
    gripEl.title = '按住拖动工具栏位置';
    gripEl.appendChild(createIconEl('grip'));

    const colorsEl = document.createElement('div');
    colorsEl.className = 'wd-colors';

    const sizeWrap = document.createElement('div');
    sizeWrap.className = 'wd-size-wrap';
    const sizeSlider = document.createElement('input');
    sizeSlider.className = 'wd-size-slider';
    sizeSlider.type = 'range';
    sizeSlider.min = '6';
    sizeSlider.max = '64';
    sizeSlider.value = '22';
    sizeSlider.title = '笔触粗细';
    const sizeValEl = document.createElement('span');
    sizeValEl.className = 'wd-size-val';
    sizeValEl.textContent = '22px';
    sizeWrap.append(sizeSlider, sizeValEl);

    toolbarEl.append(
      gripEl,
      makeBtn('highlighter', { 'data-tool': 'highlighter' }),
      makeBtn('pen', { 'data-tool': 'pen' }),
      makeBtn('eraser', { 'data-tool': 'eraser' }),
      makeBtn('pointer', { 'data-action': 'passthrough' }),
      makeDivider(),
      colorsEl,
      makeDivider(),
      sizeWrap,
      makeDivider(),
      makeBtn('undo', { 'data-action': 'undo' }),
      makeBtn('redo', { 'data-action': 'redo' }),
      makeBtn('eye', { 'data-action': 'toggleVisibility' }),
      makeBtn('trash', { 'data-action': 'clear' }, 'is-danger'),
      makeDivider(),
      makeBtn('settings', { 'data-action': 'openSettings', title: '快捷键与画笔设置' }),
      makeBtn('close', { 'data-action': 'exit' })
    );
    shadow.appendChild(toolbarEl);

    // 4. 轻提示气泡
    toastEl = document.createElement('div');
    toastEl.className = 'wd-toast';
    shadow.appendChild(toastEl);

    // 5. 页内设置弹窗（纯 DOM 创建，零 innerHTML）
    modalBackdropEl = document.createElement('div');
    modalBackdropEl.className = 'wd-modal-backdrop';

    const modal = document.createElement('div');
    modal.className = 'wd-modal';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-label', '网页荧光笔涂鸦设置');

    const mHeader = document.createElement('div');
    mHeader.className = 'wd-modal-header';
    const mTitle = document.createElement('div');
    mTitle.className = 'wd-modal-title';
    mTitle.textContent = '网页荧光笔涂鸦 · 设置';
    mHeader.append(mTitle, makeBtn('close', { 'data-modal-close': '', title: '关闭' }));

    const mTabs = document.createElement('div');
    mTabs.className = 'wd-tabs';
    const tabSc = document.createElement('button');
    tabSc.type = 'button';
    tabSc.className = 'wd-tab is-active';
    tabSc.dataset.tab = 'shortcuts';
    tabSc.textContent = '快捷键自定义';
    const tabPrefs = document.createElement('button');
    tabPrefs.type = 'button';
    tabPrefs.className = 'wd-tab';
    tabPrefs.dataset.tab = 'prefs';
    tabPrefs.textContent = '画笔与偏好';
    mTabs.append(tabSc, tabPrefs);

    const mBody = document.createElement('div');
    mBody.className = 'wd-modal-body';

    const mFooter = document.createElement('div');
    mFooter.className = 'wd-modal-footer';
    const leftBtns = document.createElement('div');
    leftBtns.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
    const btnReset = document.createElement('button');
    btnReset.type = 'button';
    btnReset.className = 'wd-pill-btn';
    btnReset.setAttribute('data-modal-reset', '');
    btnReset.textContent = '恢复默认设置';
    const btnChromeSc = document.createElement('button');
    btnChromeSc.type = 'button';
    btnChromeSc.className = 'wd-pill-btn';
    btnChromeSc.setAttribute('data-open-chrome-sc', '');
    btnChromeSc.textContent = 'Chrome 全局快捷键';
    leftBtns.append(btnReset, btnChromeSc);

    const btnDone = document.createElement('button');
    btnDone.type = 'button';
    btnDone.className = 'wd-pill-btn is-primary';
    btnDone.setAttribute('data-modal-close', '');
    btnDone.textContent = '完成';

    mFooter.append(leftBtns, btnDone);
    modal.append(mHeader, mTabs, mBody, mFooter);
    modalBackdropEl.appendChild(modal);
    shadow.appendChild(modalBackdropEl);

    (document.documentElement || document.body).appendChild(hostEl);
    applyTheme();
    bindUIEvents();
    resizeCanvas();
    syncToolbarUI();
  }

  function bindUIEvents() {
    // 画布事件
    canvas.addEventListener('pointerdown', onCanvasPointerDown);
    canvas.addEventListener('pointermove', onCanvasPointerMove);
    canvas.addEventListener('pointerup', finishPointerInteraction);
    canvas.addEventListener('pointercancel', finishPointerInteraction);
    canvas.addEventListener('pointerleave', () => {
      if (cursorEl) cursorEl.style.display = 'none';
    });
    canvas.addEventListener('wheel', onCanvasWheel, { passive: false });

    // 悬停工具栏或弹窗时隐藏画笔光标
    toolbarEl.addEventListener('pointerenter', () => {
      pointerInsideUi = true;
      updateCursorAppearance();
    });
    toolbarEl.addEventListener('pointerleave', () => {
      pointerInsideUi = false;
      updateCursorAppearance();
    });

    // 工具栏按钮点击
    toolbarEl.addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.tool) {
        selectTool(btn.dataset.tool);
      } else if (btn.dataset.action) {
        if (btn.dataset.action === 'openSettings') {
          openSettingsModal();
        } else {
          executeAction(btn.dataset.action);
        }
      } else if (btn.dataset.colorIndex !== undefined) {
        selectColorByIndex(Number(btn.dataset.colorIndex));
      }
    });

    // 粗细滑块
    const slider = toolbarEl.querySelector('.wd-size-slider');
    slider.addEventListener('input', () => {
      setActiveSize(Number(slider.value));
    });

    // 拖动浮动工具栏
    const grip = toolbarEl.querySelector('.wd-grip');
    let dragStartX = 0;
    let dragStartY = 0;
    let barStartLeft = 0;
    let barStartTop = 0;
    let dragging = false;

    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      const rect = toolbarEl.getBoundingClientRect();
      if (!toolbarDragged) {
        toolbarDragged = true;
        toolbarEl.classList.add('is-dragged');
        toolbarEl.style.left = rect.left + 'px';
        toolbarEl.style.top = rect.top + 'px';
      }
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      barStartLeft = rect.left;
      barStartTop = rect.top;
      try { grip.setPointerCapture(e.pointerId); } catch (_err) {}
    });

    grip.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = toolbarEl.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
      const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
      const nextLeft = Math.min(maxLeft, Math.max(8, barStartLeft + (e.clientX - dragStartX)));
      const nextTop = Math.min(maxTop, Math.max(8, barStartTop + (e.clientY - dragStartY)));
      toolbarEl.style.left = nextLeft + 'px';
      toolbarEl.style.top = nextTop + 'px';
    });

    const stopDrag = () => { dragging = false; };
    grip.addEventListener('pointerup', stopDrag);
    grip.addEventListener('pointercancel', stopDrag);

    // 弹窗事件（阻止事件冒泡到宿主网页，避免误触底层页面逻辑）
    const stopModalBubble = (e) => {
      e.stopPropagation();
    };
    const resetModalRangeDrag = () => {
      isDraggingModalRange = false;
    };
    modalBackdropEl.addEventListener('pointerdown', stopModalBubble);
    modalBackdropEl.addEventListener('mousedown', stopModalBubble);
    modalBackdropEl.addEventListener('wheel', stopModalBubble);
    modalBackdropEl.addEventListener('pointerup', resetModalRangeDrag);
    modalBackdropEl.addEventListener('pointercancel', resetModalRangeDrag);

    modalBackdropEl.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.target === modalBackdropEl) {
        closeSettingsModal();
        return;
      }
      const closeBtn = e.target.closest('[data-modal-close]');
      if (closeBtn) {
        closeSettingsModal();
        return;
      }
      const tabBtn = e.target.closest('[data-tab]');
      if (tabBtn) {
        activeModalTab = tabBtn.dataset.tab;
        recordingAction = null;
        renderSettingsModalContent();
        return;
      }
      if (e.target.closest('[data-modal-reset]')) {
        recordingAction = null;
        saveSettings(Config.DEFAULT_SETTINGS);
        highlighterSize = settings.highlighterSize;
        penSize = settings.penSize;
        showToast('已恢复默认快捷键和画笔设置');
        return;
      }
      if (e.target.closest('[data-open-chrome-sc]')) {
        chrome.runtime.sendMessage({ type: 'WEB_DOODLE_OPEN_CHROME_SHORTCUTS' });
        return;
      }
    });
  }

  function syncToolbarUI() {
    if (!toolbarEl) return;
    const sc = settings.shortcuts;

    const tip = (label, action) => {
      const key = sc[action];
      return key ? `${label} (${Config.formatComboForDisplay(key)})` : label;
    };

    const setBtn = (selector, label, action, isActive, disabled) => {
      const el = toolbarEl.querySelector(selector);
      if (!el) return;
      el.title = tip(label, action);
      el.classList.toggle('is-active', Boolean(isActive));
      if (typeof disabled === 'boolean') el.disabled = disabled;
    };

    setBtn('[data-tool="highlighter"]', '荧光笔（按住 Shift 画直线）', 'highlighter', !passthrough && currentTool === 'highlighter');
    setBtn('[data-tool="pen"]', '画笔（按住 Shift 画直线）', 'pen', !passthrough && currentTool === 'pen');
    setBtn('[data-tool="eraser"]', '橡皮擦（整笔擦除）', 'eraser', !passthrough && currentTool === 'eraser');
    setBtn('[data-action="passthrough"]', '指针穿透（临时点击网页）', 'passthrough', passthrough);
    setBtn('[data-action="undo"]', '撤销', 'undo', false, !history.canUndo());
    setBtn('[data-action="redo"]', '重做', 'redo', false, !history.canRedo());
    setBtn('[data-action="clear"]', '清空当前页涂鸦', 'clear', false, history.strokes.length === 0);
    setBtn('[data-action="exit"]', '退出涂鸦（保留笔迹）', 'exit', false);

    const visBtn = toolbarEl.querySelector('[data-action="toggleVisibility"]');
    if (visBtn) {
      visBtn.replaceChildren(createIconEl(strokesVisible ? 'eye' : 'eyeOff'));
      visBtn.title = tip(strokesVisible ? '隐藏当前页笔迹' : '显示当前页笔迹', 'toggleVisibility');
      visBtn.classList.toggle('is-active', !strokesVisible);
    }

    // 渲染 6 个颜色圆点 + 自定义取色器
    const colorsWrap = toolbarEl.querySelector('.wd-colors');
    if (colorsWrap) {
      colorsWrap.replaceChildren();
      settings.colors.forEach((hex, idx) => {
        const sw = document.createElement('button');
        sw.className = 'wd-swatch' + (!customColor && currentColorIndex === idx ? ' is-active' : '');
        sw.style.background = hex;
        sw.dataset.colorIndex = String(idx);
        const k = sc['color' + (idx + 1)];
        sw.title = k ? `颜色 ${idx + 1} (${Config.formatComboForDisplay(k)})` : `颜色 ${idx + 1}`;
        colorsWrap.appendChild(sw);
      });

      const pickerWrap = document.createElement('label');
      pickerWrap.className = 'wd-color-picker-wrap';
      pickerWrap.title = '自定义颜色';
      pickerWrap.textContent = '+';
      if (customColor) {
        pickerWrap.style.background = customColor;
        pickerWrap.style.borderStyle = 'solid';
        pickerWrap.style.color = '#fff';
      }
      const picker = document.createElement('input');
      picker.type = 'color';
      picker.value = getActiveColor();
      picker.addEventListener('input', () => {
        customColor = picker.value;
        if (currentTool === 'eraser') currentTool = lastDrawTool;
        syncToolbarUI();
        updateCursorAppearance();
      });
      pickerWrap.appendChild(picker);
      colorsWrap.appendChild(pickerWrap);
    }

    // 粗细滑块随当前工具切换范围
    const slider = toolbarEl.querySelector('.wd-size-slider');
    const sizeVal = toolbarEl.querySelector('.wd-size-val');
    if (slider && sizeVal) {
      if (currentTool === 'highlighter') {
        slider.min = '6';
        slider.max = '64';
        slider.value = String(highlighterSize);
        sizeVal.textContent = highlighterSize + 'px';
      } else if (currentTool === 'pen') {
        slider.min = '1';
        slider.max = '24';
        slider.value = String(penSize);
        sizeVal.textContent = penSize + 'px';
      } else {
        slider.min = '6';
        slider.max = '40';
        slider.value = String(settings.eraserRadius);
        sizeVal.textContent = settings.eraserRadius + 'px';
      }
    }
  }

  // ===================== 页内设置弹窗（实时修改全部快捷键） =====================
  function openSettingsModal() {
    ensureMounted();
    modalOpen = true;
    recordingAction = null;
    lastRenderedModalTab = null;
    isDraggingModalRange = false;
    modalBackdropEl.classList.add('is-open');
    updateCanvasInteractivity();
    renderSettingsModalContent();
  }

  function closeSettingsModal() {
    modalOpen = false;
    recordingAction = null;
    lastRenderedModalTab = null;
    isDraggingModalRange = false;
    if (modalBackdropEl) modalBackdropEl.classList.remove('is-open');
    updateCanvasInteractivity();
  }

  function renderSettingsModalContent(conflictMsg) {
    if (!modalBackdropEl) return;
    const tabs = modalBackdropEl.querySelectorAll('.wd-tab');
    tabs.forEach((t) => t.classList.toggle('is-active', t.dataset.tab === activeModalTab));

    const body = modalBackdropEl.querySelector('.wd-modal-body');
    const prevScrollTop = lastRenderedModalTab === activeModalTab ? body.scrollTop : 0;
    lastRenderedModalTab = activeModalTab;
    body.replaceChildren();

    if (activeModalTab === 'shortcuts') {
      const tip = document.createElement('div');
      tip.className = 'wd-conflict-tip';
      tip.textContent = conflictMsg || '';
      body.appendChild(tip);

      const groups = [];
      const byGroup = new Map();
      for (const item of Config.SHORTCUT_META) {
        if (!byGroup.has(item.group)) {
          byGroup.set(item.group, []);
          groups.push(item.group);
        }
        byGroup.get(item.group).push(item);
      }

      for (const groupName of groups) {
        const gTitle = document.createElement('div');
        gTitle.className = 'wd-group-title';
        gTitle.textContent = groupName;
        body.appendChild(gTitle);

        for (const item of byGroup.get(groupName)) {
          const row = document.createElement('div');
          row.className = 'wd-sc-row';

          const info = document.createElement('div');
          info.className = 'wd-sc-info';
          const lblSpan = document.createElement('span');
          lblSpan.className = 'wd-sc-label';
          lblSpan.textContent = item.label;
          const hintSpan = document.createElement('span');
          hintSpan.className = 'wd-sc-hint';
          hintSpan.textContent = item.hint;
          info.append(lblSpan, hintSpan);

          const actions = document.createElement('div');
          actions.className = 'wd-sc-actions';

          const isRec = recordingAction === item.action;
          const keyBtn = document.createElement('button');
          keyBtn.className = 'wd-key-btn' + (isRec ? ' is-recording' : '');
          keyBtn.textContent = isRec
            ? '请按键...'
            : Config.formatComboForDisplay(settings.shortcuts[item.action]);
          keyBtn.title = '点击后直接按下新的快捷键组合';
          keyBtn.addEventListener('click', () => {
            recordingAction = isRec ? null : item.action;
            renderSettingsModalContent();
          });

          const clearBtn = document.createElement('button');
          clearBtn.className = 'wd-key-clear';
          clearBtn.textContent = '清除';
          clearBtn.title = '取消绑定此快捷键';
          clearBtn.addEventListener('click', () => {
            const next = JSON.parse(JSON.stringify(settings));
            next.shortcuts[item.action] = '';
            recordingAction = null;
            saveSettings(next);
          });

          actions.appendChild(keyBtn);
          actions.appendChild(clearBtn);
          row.appendChild(info);
          row.appendChild(actions);
          body.appendChild(row);
        }
      }
      body.scrollTop = prevScrollTop;
      return;
    }

    // Tab 2: 画笔与偏好
    const defaultToolRow = document.createElement('div');
    defaultToolRow.className = 'wd-pref-row';
    const dtLbl = document.createElement('span');
    dtLbl.textContent = '默认启动工具';
    const dtSel = document.createElement('select');
    dtSel.className = 'wd-select';
    for (const [val, txt] of [['pen', '画笔'], ['highlighter', '荧光笔']]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = txt;
      dtSel.appendChild(opt);
    }
    dtSel.value = settings.defaultTool;
    dtSel.addEventListener('change', () => {
      currentTool = dtSel.value;
      lastDrawTool = dtSel.value;
      saveSettings(Object.assign({}, settings, { defaultTool: dtSel.value, defaultToolExplicit: true }));
    });
    defaultToolRow.append(dtLbl, dtSel);
    body.appendChild(defaultToolRow);

    const makeRangeRow = (label, min, max, step, value, suffix, onChange) => {
      const row = document.createElement('div');
      row.className = 'wd-pref-row';
      const lbl = document.createElement('span');
      lbl.textContent = label;
      const ctrl = document.createElement('div');
      ctrl.className = 'wd-pref-ctrl';
      const input = document.createElement('input');
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(value);
      const valEl = document.createElement('span');
      valEl.style.minWidth = '42px';
      valEl.style.textAlign = 'right';
      valEl.textContent = suffix === '%' ? Math.round(value * 100) + '%' : value + suffix;
      input.addEventListener('pointerdown', () => {
        isDraggingModalRange = true;
      });
      const stopRangeDrag = () => {
        isDraggingModalRange = false;
      };
      input.addEventListener('pointerup', stopRangeDrag);
      input.addEventListener('pointercancel', stopRangeDrag);
      input.addEventListener('change', stopRangeDrag);
      input.addEventListener('input', () => {
        const v = Number(input.value);
        valEl.textContent = suffix === '%' ? Math.round(v * 100) + '%' : v + suffix;
        onChange(v);
      });
      ctrl.appendChild(input);
      ctrl.appendChild(valEl);
      row.appendChild(lbl);
      row.appendChild(ctrl);
      return row;
    };

    const makeToggleRow = (label, checked, onChange) => {
      const row = document.createElement('div');
      row.className = 'wd-pref-row';
      const lbl = document.createElement('span');
      lbl.textContent = label;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = Boolean(checked);
      input.style.width = '16px';
      input.style.height = '16px';
      input.style.cursor = 'pointer';
      input.addEventListener('change', () => onChange(input.checked));
      row.appendChild(lbl);
      row.appendChild(input);
      return row;
    };

    body.appendChild(makeRangeRow('荧光笔默认粗细', 6, 64, 1, settings.highlighterSize, 'px', (v) => {
      highlighterSize = v;
      saveSettings(Object.assign({}, settings, { highlighterSize: v }), { skipModalRender: true });
    }));
    body.appendChild(makeRangeRow('荧光笔透明度', 0.12, 0.75, 0.02, settings.highlighterOpacity, '%', (v) => {
      saveSettings(Object.assign({}, settings, { highlighterOpacity: v }), { skipModalRender: true });
    }));
    body.appendChild(makeRangeRow('画笔默认粗细', 1, 24, 1, settings.penSize, 'px', (v) => {
      penSize = v;
      saveSettings(Object.assign({}, settings, { penSize: v }), { skipModalRender: true });
    }));
    body.appendChild(makeRangeRow('橡皮擦感应半径', 6, 40, 1, settings.eraserRadius, 'px', (v) => {
      saveSettings(Object.assign({}, settings, { eraserRadius: v }), { skipModalRender: true });
    }));

    // 6 个预设颜色自定义
    const palRow = document.createElement('div');
    palRow.className = 'wd-pref-row';
    const palLbl = document.createElement('span');
    palLbl.textContent = '6 个预设颜色（点击色块修改）';
    const palEdit = document.createElement('div');
    palEdit.className = 'wd-palette-edit';
    settings.colors.forEach((hex, idx) => {
      const inp = document.createElement('input');
      inp.type = 'color';
      inp.value = hex;
      inp.title = `颜色 ${idx + 1}`;
      inp.addEventListener('change', () => {
        const nextColors = settings.colors.slice();
        nextColors[idx] = inp.value;
        saveSettings(Object.assign({}, settings, { colors: nextColors, colorsExplicit: true }));
      });
      palEdit.appendChild(inp);
    });
    palRow.appendChild(palLbl);
    palRow.appendChild(palEdit);
    body.appendChild(palRow);

    // 主题选择
    const themeRow = document.createElement('div');
    themeRow.className = 'wd-pref-row';
    const themeLbl = document.createElement('span');
    themeLbl.textContent = '工具栏外观主题';
    const sel = document.createElement('select');
    sel.className = 'wd-select';
    for (const [val, txt] of [['auto', '跟随系统'], ['dark', '深色毛玻璃'], ['light', '浅色毛玻璃']]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = txt;
      sel.appendChild(opt);
    }
    sel.value = settings.toolbarTheme;
    sel.addEventListener('change', () => {
      saveSettings(Object.assign({}, settings, { toolbarTheme: sel.value }));
    });
    themeRow.appendChild(themeLbl);
    themeRow.appendChild(sel);
    body.appendChild(themeRow);

    body.appendChild(makeToggleRow('切换工具/快捷键时显示轻提示', settings.showToast, (checked) => {
      saveSettings(Object.assign({}, settings, { showToast: checked }));
    }));

    body.appendChild(makeToggleRow('刷新页面后自动保留本页涂鸦（仅存本地）', settings.persistPerPage, (checked) => {
      saveSettings(Object.assign({}, settings, { persistPerPage: checked }));
      if (checked) savePageStrokesIfNeeded();
    }));

    body.scrollTop = prevScrollTop;
  }

  function handleModalKeyDown(e) {
    if (!recordingAction) {
      if (e.key === 'Escape' || e.code === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSettingsModal();
      }
      return;
    }

    e.preventDefault();
    e.stopPropagation();

    if (e.code === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
      // 如果正在给 exit 录制，允许直接绑定 Esc；否则按 Esc 取消录制
      if (recordingAction !== 'exit') {
        recordingAction = null;
        renderSettingsModalContent();
        return;
      }
    }

    const combo = Config.eventToCombo(e);
    if (!combo) return;

    const reservedWarn = Config.getReservedWarning(combo);
    if (reservedWarn) {
      renderSettingsModalContent(reservedWarn);
      return;
    }

    const conflict = Config.findShortcutConflict(settings.shortcuts, recordingAction, combo);
    if (conflict) {
      renderSettingsModalContent(`快捷键「${Config.formatComboForDisplay(combo)}」已被「${Config.getActionLabel(conflict)}」占用，请换一个键或先清除原绑定。`);
      return;
    }

    const next = JSON.parse(JSON.stringify(settings));
    next.shortcuts[recordingAction] = combo;
    const savedLabel = Config.getActionLabel(recordingAction);
    recordingAction = null;
    saveSettings(next);
    showToast(`已将「${savedLabel}」改为 ${Config.formatComboForDisplay(combo)}`);
  }

  // ===================== 全局事件监听与消息通道 =====================
  window.addEventListener('keydown', onGlobalKeyDown, true);

  // 捕获阶段监听 scroll，兼顾 window 与内部滚动容器（ChatGPT / Notion 等）
  window.addEventListener('scroll', () => {
    if (canvas && strokesVisible && (history.strokes.length > 0 || activeStroke)) {
      scheduleRender();
    }
  }, { capture: true, passive: true });

  window.addEventListener('resize', () => {
    if (!canvas) return;
    resizeCanvas();
    scheduleRender();
  }, { passive: true });

  if (chrome && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'WEB_DOODLE_TOGGLE') {
        toggleDrawingMode();
        sendResponse({ active });
      }
    });
  }

  // 多标签页设置实时同步
  if (chrome && chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[Config.STORAGE_KEY]) return;
      const oldVal = changes[Config.STORAGE_KEY].oldValue;
      settings = Config.mergeSettings(changes[Config.STORAGE_KEY].newValue);
      if (!oldVal || oldVal.highlighterSize !== settings.highlighterSize) {
        highlighterSize = settings.highlighterSize;
      }
      if (!oldVal || oldVal.penSize !== settings.penSize) {
        penSize = settings.penSize;
      }
      applyTheme();
      syncToolbarUI();
      updateCursorAppearance();
      const activeInShadow = shadow && shadow.activeElement;
      const draggingModalRange = isDraggingModalRange || Boolean(
        activeInShadow &&
        activeInShadow.tagName === 'INPUT' &&
        activeInShadow.type === 'range' &&
        modalBackdropEl &&
        modalBackdropEl.contains(activeInShadow)
      );
      if (modalOpen && !draggingModalRange) renderSettingsModalContent();
    });
  }

  // 初始化加载设置（以及按需还原本页本地涂鸦）
  loadSettings().then(() => {
    restorePageStrokesIfNeeded();
  });
})();
