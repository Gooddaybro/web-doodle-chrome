(function (global) {
  'use strict';

  function computeBounds(points, pad) {
    if (!points || points.length === 0) {
      return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const margin = Number.isFinite(pad) ? pad : 0;
    return {
      minX: minX - margin,
      minY: minY - margin,
      maxX: maxX + margin,
      maxY: maxY + margin
    };
  }

  function pointToSegmentDistSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) {
      const rx = px - x1;
      const ry = py - y1;
      return rx * rx + ry * ry;
    }
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const projX = x1 + t * dx;
    const projY = y1 + t * dy;
    const rx = px - projX;
    const ry = py - projY;
    return rx * rx + ry * ry;
  }

  function hitTestStroke(stroke, x, y, eraserRadius) {
    if (!stroke || !stroke.points || stroke.points.length === 0) return false;
    const hitRadius = (eraserRadius || 12) + (stroke.size || 4) * 0.5;
    const b = stroke.bounds || computeBounds(stroke.points, 0);
    if (
      x < b.minX - hitRadius ||
      x > b.maxX + hitRadius ||
      y < b.minY - hitRadius ||
      y > b.maxY + hitRadius
    ) {
      return false;
    }

    const rSq = hitRadius * hitRadius;
    const pts = stroke.points;
    if (pts.length === 1) {
      const dx = x - pts[0].x;
      const dy = y - pts[0].y;
      return dx * dx + dy * dy <= rSq;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const dSq = pointToSegmentDistSq(x, y, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y);
      if (dSq <= rSq) return true;
    }
    return false;
  }

  function snapStraightLine(startPt, endPt) {
    const dx = endPt.x - startPt.x;
    const dy = endPt.y - startPt.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return { x: endPt.x, y: endPt.y };

    const angle = Math.atan2(dy, dx);
    const step = Math.PI / 4; // 45 度吸附（水平、垂直、45度斜线）
    const nearest = Math.round(angle / step) * step;
    const threshold = (8 * Math.PI) / 180; // 8 度容差

    if (Math.abs(angle - nearest) <= threshold) {
      return {
        x: startPt.x + Math.cos(nearest) * dist,
        y: startPt.y + Math.sin(nearest) * dist
      };
    }
    return { x: endPt.x, y: endPt.y };
  }

  function shouldAppendPoint(points, x, y, minDist) {
    if (!points || points.length === 0) return true;
    const last = points[points.length - 1];
    const minD = Number.isFinite(minDist) ? minDist : 1.5;
    const dx = x - last.x;
    const dy = y - last.y;
    return dx * dx + dy * dy >= minD * minD;
  }

  function drawSmoothStroke(ctx, stroke) {
    const pts = stroke.points;
    if (!pts || pts.length === 0) return;

    ctx.save();
    ctx.globalAlpha = stroke.opacity;
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = stroke.size;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, stroke.size * 0.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      return;
    }

    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);

    if (pts.length === 2) {
      ctx.lineTo(pts[1].x, pts[1].y);
    } else {
      for (let i = 1; i < pts.length - 1; i++) {
        const midX = (pts[i].x + pts[i + 1].x) * 0.5;
        const midY = (pts[i].y + pts[i + 1].y) * 0.5;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last.x, last.y);
    }

    ctx.stroke();
    ctx.restore();
  }

  class StrokeHistory {
    constructor(maxHistory) {
      this.maxHistory = maxHistory || 100;
      this.strokes = [];
      this.undoStack = [];
      this.redoStack = [];
    }

    _pushUndo(entry) {
      this.undoStack.push(entry);
      if (this.undoStack.length > this.maxHistory) {
        this.undoStack.shift();
      }
      this.redoStack.length = 0;
    }

    addStroke(stroke) {
      if (!stroke.bounds) {
        stroke.bounds = computeBounds(stroke.points, 0);
      }
      this.strokes.push(stroke);
      this._pushUndo({ type: 'add', stroke });
    }

    removeStrokesByIds(ids) {
      const idSet = ids instanceof Set ? ids : new Set(ids);
      if (idSet.size === 0) return [];
      const removed = [];
      for (let i = this.strokes.length - 1; i >= 0; i--) {
        if (idSet.has(this.strokes[i].id)) {
          removed.push({ index: i, stroke: this.strokes[i] });
          this.strokes.splice(i, 1);
        }
      }
      if (removed.length > 0) {
        // 按原始索引升序保存，方便撤销时按序插回
        removed.reverse();
        this._pushUndo({ type: 'remove', items: removed });
      }
      return removed;
    }

    clearAll() {
      if (this.strokes.length === 0) return false;
      const snapshot = this.strokes.slice();
      this.strokes = [];
      this._pushUndo({ type: 'clear', strokes: snapshot });
      return true;
    }

    loadInitial(strokes) {
      this.strokes = Array.isArray(strokes) ? strokes.slice() : [];
      this.undoStack.length = 0;
      this.redoStack.length = 0;
    }

    canUndo() {
      return this.undoStack.length > 0;
    }

    canRedo() {
      return this.redoStack.length > 0;
    }

    undo() {
      if (this.undoStack.length === 0) return false;
      const op = this.undoStack.pop();
      if (op.type === 'add') {
        const idx = this.strokes.findIndex((s) => s.id === op.stroke.id);
        if (idx !== -1) this.strokes.splice(idx, 1);
      } else if (op.type === 'remove') {
        for (const item of op.items) {
          const insertAt = Math.min(item.index, this.strokes.length);
          this.strokes.splice(insertAt, 0, item.stroke);
        }
      } else if (op.type === 'clear') {
        this.strokes = op.strokes.slice();
      }
      this.redoStack.push(op);
      return true;
    }

    redo() {
      if (this.redoStack.length === 0) return false;
      const op = this.redoStack.pop();
      if (op.type === 'add') {
        this.strokes.push(op.stroke);
      } else if (op.type === 'remove') {
        const idSet = new Set(op.items.map((item) => item.stroke.id));
        this.strokes = this.strokes.filter((s) => !idSet.has(s.id));
      } else if (op.type === 'clear') {
        this.strokes = [];
      }
      this.undoStack.push(op);
      return true;
    }
  }

  const api = {
    computeBounds,
    pointToSegmentDistSq,
    hitTestStroke,
    snapStraightLine,
    shouldAppendPoint,
    drawSmoothStroke,
    StrokeHistory
  };

  global.WebDoodleEngine = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
