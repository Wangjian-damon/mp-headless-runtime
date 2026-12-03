import fs from 'node:fs';
import path from 'node:path';
import {
  invokeWxAsync,
  parseInlineDimensionPx,
  parseAttrNumber,
  findMatchingAstNodes,
  readImageDimensionsFromBuffer
} from './common.mjs';

function serializeCanvasArg(arg) {
  if (arg === null || arg === undefined) return arg;
  if (typeof arg !== 'object') return arg;
  if (arg.__mpGradient) return { __mpGradient: { ...arg.__mpGradient, stops: [...arg.__mpGradient.stops] } };
  if (arg.__mpPattern) return { __mpPattern: { ...arg.__mpPattern } };
  if (arg.__mpImage) {
    return {
      __mpImage: true,
      src: arg.src || '',
      dataUri: arg.__dataUri || null,
      width: arg.width || 0,
      height: arg.height || 0
    };
  }
  if (arg.__mpPath2D) {
    return { __mpPath2D: true, ops: arg.__ops.map((o) => ({ ...o, args: [...o.args] })) };
  }
  if (arg.data && typeof arg.width === 'number' && typeof arg.height === 'number') {
    return { __mpImageData: true, width: arg.width, height: arg.height };
  }
  if (Array.isArray(arg)) return arg.map(serializeCanvasArg);
  return { ...arg };
}

function createPath2DStub(initPath) {
  const ops = [];
  if (initPath && initPath.__mpPath2D && Array.isArray(initPath.__ops)) {
    ops.push(...initPath.__ops.map((o) => ({ ...o, args: [...o.args] })));
  } else if (typeof initPath === 'string' && initPath.trim()) {
    ops.push({ method: 'svgPath', args: [initPath] });
  }
  const p = {
    __mpPath2D: true,
    __ops: ops
  };
  for (const method of ['moveTo', 'lineTo', 'arc', 'arcTo', 'rect', 'roundRect', 'ellipse', 'bezierCurveTo', 'quadraticCurveTo', 'closePath']) {
    p[method] = (...args) => {
      ops.push({ method, args });
    };
  }
  p.addPath = (other) => {
    if (other?.__mpPath2D && Array.isArray(other.__ops)) {
      ops.push(...other.__ops.map((o) => ({ ...o, args: [...o.args] })));
    }
  };
  return p;
}

/**
 * 1. Canvas 2D + Legacy Canvas Bridge
 */
export function installCanvas2dShim(session) {
  const registry = new Map();
  session.__mpCanvasRegistry = registry;
  const activeTimers = new Set();
  session.__mpNativeCleanupFns.push(() => {
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
  });

  function createCanvasRecord(meta = {}) {
    const record = {
      key: meta.key || `canvas:${registry.size + 1}`,
      id: meta.id || '',
      canvasId: meta.canvasId || '',
      nodeId: meta.nodeId || '',
      selector: meta.selector || '',
      type: meta.type || '2d',
      width: meta.width || 300,
      height: meta.height || 150,
      cssWidth: meta.cssWidth || meta.width || 300,
      cssHeight: meta.cssHeight || meta.height || 150,
      commands: [],
      revision: 0,
      lastDataUrl: null
    };

    const state = {
      fillStyle: '#000000',
      strokeStyle: '#000000',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      miterLimit: 10,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      font: '10px sans-serif',
      textAlign: 'start',
      textBaseline: 'alphabetic',
      direction: 'inherit',
      shadowBlur: 0,
      shadowColor: 'rgba(0, 0, 0, 0)',
      shadowOffsetX: 0,
      shadowOffsetY: 0,
      lineDashOffset: 0,
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
      filter: 'none'
    };
    const stateStack = [];
    let lineDash = [];

    const markDirty = () => {
      record.revision += 1;
      session.__bumpRenderEpoch?.();
    };

    const pushCommand = (cmd) => {
      record.commands.push(cmd);
      markDirty();
    };

    const ctx = {};
    for (const prop of Object.keys(state)) {
      Object.defineProperty(ctx, prop, {
        enumerable: true,
        configurable: true,
        get() {
          return state[prop];
        },
        set(val) {
          state[prop] = val;
          pushCommand({ kind: 'prop', prop, value: serializeCanvasArg(val) });
        }
      });
    }

    const drawMethods = [
      'fillRect',
      'strokeRect',
      'clearRect',
      'beginPath',
      'closePath',
      'moveTo',
      'lineTo',
      'arc',
      'arcTo',
      'rect',
      'roundRect',
      'ellipse',
      'quadraticCurveTo',
      'bezierCurveTo',
      'fill',
      'stroke',
      'clip',
      'scale',
      'rotate',
      'translate',
      'transform',
      'setTransform',
      'resetTransform',
      'fillText',
      'strokeText',
      'drawImage',
      'putImageData'
    ];
    for (const method of drawMethods) {
      ctx[method] = (...args) => {
        pushCommand({ kind: 'call', method, args: args.map(serializeCanvasArg) });
      };
    }

    ctx.save = () => {
      stateStack.push({ ...state, __lineDash: [...lineDash] });
      pushCommand({ kind: 'call', method: 'save', args: [] });
    };
    ctx.restore = () => {
      const prev = stateStack.pop();
      if (prev) {
        const { __lineDash, ...rest } = prev;
        Object.assign(state, rest);
        lineDash = __lineDash || [];
      }
      pushCommand({ kind: 'call', method: 'restore', args: [] });
    };
    ctx.setLineDash = (segments) => {
      lineDash = Array.isArray(segments) ? segments.map(Number) : [];
      pushCommand({ kind: 'call', method: 'setLineDash', args: [lineDash] });
    };
    ctx.getLineDash = () => [...lineDash];
    ctx.measureText = (text = '') => {
      const str = String(text);
      const fontMatch = /(\d+(?:\.\d+)?)px/i.exec(String(state.font || '14px'));
      const px = fontMatch ? Number(fontMatch[1]) : 14;
      let units = 0;
      for (const ch of str) {
        units += ch.charCodeAt(0) > 127 ? 1.0 : 0.56;
      }
      return {
        width: Math.round(units * px * 100) / 100,
        actualBoundingBoxAscent: Math.round(px * 0.8),
        actualBoundingBoxDescent: Math.round(px * 0.2),
        fontBoundingBoxAscent: Math.round(px * 0.85),
        fontBoundingBoxDescent: Math.round(px * 0.2)
      };
    };
    ctx.createLinearGradient = (x0, y0, x1, y1) => {
      const grad = {
        __mpGradient: { kind: 'linear', args: [x0, y0, x1, y1], stops: [] },
        addColorStop(offset, color) {
          this.__mpGradient.stops.push([Number(offset), String(color)]);
        }
      };
      return grad;
    };
    ctx.createRadialGradient = (x0, y0, r0, x1, y1, r1) => {
      const grad = {
        __mpGradient: { kind: 'radial', args: [x0, y0, r0, x1, y1, r1], stops: [] },
        addColorStop(offset, color) {
          this.__mpGradient.stops.push([Number(offset), String(color)]);
        }
      };
      return grad;
    };
    ctx.createPattern = (image, repetition = 'repeat') => ({
      __mpPattern: { image: serializeCanvasArg(image), repetition }
    });
    ctx.createImageData = (w, h) => {
      const width = typeof w === 'object' && w ? Math.max(1, Math.round(w.width || 1)) : Math.max(1, Math.round(w || 1));
      const height = typeof w === 'object' && w ? Math.max(1, Math.round(w.height || 1)) : Math.max(1, Math.round(h || 1));
      return { width, height, data: new Uint8ClampedArray(width * height * 4) };
    };
    ctx.getImageData = (_sx, _sy, sw, sh) => ctx.createImageData(sw || record.width, sh || record.height);
    ctx.isPointInPath = () => false;
    ctx.isPointInStroke = () => false;

    const canvasNode = {
      type: 'canvas',
      id: record.id,
      canvasId: record.canvasId,
      nodeId: record.nodeId,
      __mpCanvasKey: record.key,
      __getCanvasRecord: () => record,
      get width() {
        return record.width;
      },
      set width(val) {
        const next = Math.max(1, Math.round(Number(val) || 300));
        record.width = next;
        // HTML5 spec: assigning canvas.width clears drawing buffer
        record.commands = [];
        markDirty();
      },
      get height() {
        return record.height;
      },
      set height(val) {
        const next = Math.max(1, Math.round(Number(val) || 150));
        record.height = next;
        record.commands = [];
        markDirty();
      },
      getContext(type = '2d') {
        if (String(type).toLowerCase() === '2d') return ctx;
        return {
          canvas: canvasNode,
          viewport() {},
          clearColor() {},
          clear() {},
          getParameter: () => '',
          getExtension: () => null
        };
      },
      createImage() {
        let srcVal = '';
        const img = {
          __mpImage: true,
          __dataUri: null,
          width: 0,
          height: 0,
          complete: false,
          onload: null,
          onerror: null,
          get src() {
            return srcVal;
          },
          set src(nextSrc) {
            srcVal = String(nextSrc || '');
            img.complete = false;
            img.__dataUri = null;
            if (!srcVal) return;
            // Attempt to load local artifact file for real dimensions + Chromium data URI
            try {
              if (/^data:image\//i.test(srcVal)) {
                img.__dataUri = srcVal;
                const b64 = srcVal.split(',')[1];
                if (b64) {
                  const dims = readImageDimensionsFromBuffer(Buffer.from(b64, 'base64'));
                  if (dims) {
                    img.width = dims.width;
                    img.height = dims.height;
                  }
                }
              } else if (!/^https?:\/\//i.test(srcVal)) {
                const mpRoot = session.project?.miniprogramRootPath;
                if (mpRoot) {
                  const clean = srcVal.split('?')[0].split('#')[0];
                  const routeDir = path.posix.dirname(String(session.currentPageInstance?.route || '').replace(/^\/+/, ''));
                  const candidates = clean.startsWith('/')
                    ? [path.resolve(mpRoot, clean.slice(1))]
                    : [
                        path.resolve(mpRoot, path.posix.normalize(path.posix.join(routeDir, clean))),
                        path.resolve(mpRoot, clean.replace(/^\.\//, ''))
                      ];
                  for (const abs of candidates) {
                    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
                      const buf = fs.readFileSync(abs);
                      const dims = readImageDimensionsFromBuffer(buf);
                      if (dims) {
                        img.width = dims.width;
                        img.height = dims.height;
                      }
                      const ext = path.extname(abs).toLowerCase();
                      const mime =
                        ext === '.png'
                          ? 'image/png'
                          : ext === '.jpg' || ext === '.jpeg'
                          ? 'image/jpeg'
                          : ext === '.gif'
                          ? 'image/gif'
                          : ext === '.webp'
                          ? 'image/webp'
                          : ext === '.svg'
                          ? 'image/svg+xml'
                          : 'application/octet-stream';
                      img.__dataUri = `data:${mime};base64,${buf.toString('base64')}`;
                      break;
                    }
                  }
                }
              }
            } catch {
              // ignore local image probe errors
            }
            if (!img.width) img.width = 100;
            if (!img.height) img.height = 100;
            const tid = setTimeout(() => {
              activeTimers.delete(tid);
              if (session.isClosed) return;
              img.complete = true;
              img.onload?.({ type: 'load', target: img });
            }, 0);
            activeTimers.add(tid);
          }
        };
        return img;
      },
      createImageData: (data, w, h) => {
        if (typeof data === 'number') return ctx.createImageData(data, w);
        return { width: w || 1, height: h || 1, data: data || new Uint8ClampedArray((w || 1) * (h || 1) * 4) };
      },
      createPath2D: (p) => createPath2DStub(p),
      requestAnimationFrame(cb) {
        const tid = setTimeout(() => {
          activeTimers.delete(tid);
          if (!session.isClosed && typeof cb === 'function') cb(Date.now());
        }, 16);
        activeTimers.add(tid);
        return tid;
      },
      cancelAnimationFrame(tid) {
        clearTimeout(tid);
        activeTimers.delete(tid);
      },
      toDataURL() {
        if (record.lastDataUrl) return record.lastDataUrl;
        // Minimal valid 1x1 transparent PNG data URL fallback in pure headless-logic mode
        return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      }
    };

    ctx.canvas = canvasNode;
    record.node = canvasNode;
    record.ctx = ctx;
    registry.set(record.key, record);
    return record;
  }

  function getOrCreateCanvasForAstNode(astNode, selector) {
    const attribs = astNode?.attribs || {};
    const id = attribs.id || '';
    const canvasId = attribs['canvas-id'] || '';
    const nodeId = attribs['data-sim-node'] || '';
    const key = id ? `id:${id}` : canvasId ? `canvasId:${canvasId}` : nodeId ? `node:${nodeId}` : `sel:${selector}`;
    const winW = session.getWindowInfo?.()?.windowWidth || 375;
    const cssWidth =
      parseInlineDimensionPx(attribs.style, 'width', winW) ||
      parseAttrNumber(attribs.width) ||
      300;
    const cssHeight =
      parseInlineDimensionPx(attribs.style, 'height', winW) ||
      parseAttrNumber(attribs.height) ||
      150;
    let rec = registry.get(key);
    if (!rec) {
      rec = createCanvasRecord({
        key,
        id,
        canvasId,
        nodeId,
        selector,
        type: attribs.type || '2d',
        width: cssWidth,
        height: cssHeight,
        cssWidth,
        cssHeight
      });
    } else {
      rec.nodeId = nodeId || rec.nodeId;
      rec.cssWidth = cssWidth;
      rec.cssHeight = cssHeight;
      rec.node.nodeId = rec.nodeId;
    }
    return rec;
  }

  // Intercept executeSelectorQuery so <canvas type="2d"> returns a full Canvas 2D node + non-zero size
  if (typeof session.executeSelectorQuery === 'function' && !session.__canvas2dSelectorPatched) {
    const origExec = session.executeSelectorQuery.bind(session);
    session.executeSelectorQuery = (requests, scope) => {
      const results = origExec(requests, scope);
      if (!Array.isArray(requests) || !Array.isArray(results)) return results;
      let renderedRoot = null;
      const getRoot = () => {
        if (!renderedRoot) renderedRoot = session.renderCurrentPage()?.root || null;
        return renderedRoot;
      };
      return results.map((res, idx) => {
        const req = requests[idx];
        if (!req || req.target === 'viewport' || !req.selector) return res;
        const fields = req.fields || {};
        const matches = findMatchingAstNodes(getRoot(), req.selector);
        const enhanceItem = (item, astNode) => {
          if (!astNode || String(astNode.name || '').toLowerCase() !== 'canvas') return item;
          const out = item && typeof item === 'object' ? { ...item } : {};
          const rec = getOrCreateCanvasForAstNode(astNode, req.selector);
          if (fields.size || fields.rect) {
            if (!out.width || out.width <= 0) out.width = rec.cssWidth;
            if (!out.height || out.height <= 0) out.height = rec.cssHeight;
            if (fields.rect) {
              if (out.right === undefined || out.right <= (out.left || 0)) out.right = (out.left || 0) + out.width;
              if (out.bottom === undefined || out.bottom <= (out.top || 0)) out.bottom = (out.top || 0) + out.height;
            }
          }
          if (fields.node) out.node = rec.node;
          if (fields.context) out.context = rec.ctx;
          return out;
        };
        if (req.single) {
          return matches[0] ? enhanceItem(res, matches[0]) : res;
        }
        if (Array.isArray(res)) {
          return res.map((item, mIdx) => enhanceItem(item, matches[mIdx]));
        }
        return res;
      });
    };
    session.__canvas2dSelectorPatched = true;
  }

  // Mirror legacy wx.createCanvasContext(canvasId) draw commands into __mpCanvasRegistry for Chromium rendering
  if (typeof session.createCanvasContext === 'function' && !session.__legacyCanvasBridgePatched) {
    const origCreateCanvasCtx = session.createCanvasContext.bind(session);
    session.createCanvasContext = (canvasId, scope) => {
      const legacyCtx = origCreateCanvasCtx(canvasId, scope);
      const key = `canvasId:${canvasId}`;
      let rec = registry.get(key);
      if (!rec) {
        rec = createCanvasRecord({ key, canvasId, type: 'legacy', width: 300, height: 150 });
      }
      let pendingOps = [];
      const wrapLegacyMethod = (name, mapper) => {
        const orig = typeof legacyCtx[name] === 'function' ? legacyCtx[name].bind(legacyCtx) : null;
        legacyCtx[name] = (...args) => {
          mapper(...args);
          return orig ? orig(...args) : legacyCtx;
        };
      };
      wrapLegacyMethod('setFillStyle', (v) => pendingOps.push({ kind: 'prop', prop: 'fillStyle', value: serializeCanvasArg(v) }));
      wrapLegacyMethod('setStrokeStyle', (v) => pendingOps.push({ kind: 'prop', prop: 'strokeStyle', value: serializeCanvasArg(v) }));
      wrapLegacyMethod('setLineWidth', (v) => pendingOps.push({ kind: 'prop', prop: 'lineWidth', value: Number(v) }));
      wrapLegacyMethod('setLineCap', (v) => pendingOps.push({ kind: 'prop', prop: 'lineCap', value: String(v) }));
      wrapLegacyMethod('setLineJoin', (v) => pendingOps.push({ kind: 'prop', prop: 'lineJoin', value: String(v) }));
      wrapLegacyMethod('setGlobalAlpha', (v) => pendingOps.push({ kind: 'prop', prop: 'globalAlpha', value: Number(v) }));
      wrapLegacyMethod('setFontSize', (sz) => pendingOps.push({ kind: 'prop', prop: 'font', value: `${Number(sz) || 14}px sans-serif` }));
      wrapLegacyMethod('setTextAlign', (v) => pendingOps.push({ kind: 'prop', prop: 'textAlign', value: String(v) }));
      wrapLegacyMethod('setTextBaseline', (v) => pendingOps.push({ kind: 'prop', prop: 'textBaseline', value: String(v) }));
      wrapLegacyMethod('setLineDash', (pattern, offset = 0) => {
        pendingOps.push({ kind: 'call', method: 'setLineDash', args: [Array.isArray(pattern) ? pattern : []] });
        pendingOps.push({ kind: 'prop', prop: 'lineDashOffset', value: Number(offset) || 0 });
      });
      wrapLegacyMethod('setShadow', (ox, oy, blur, color) => {
        pendingOps.push({ kind: 'prop', prop: 'shadowOffsetX', value: Number(ox) || 0 });
        pendingOps.push({ kind: 'prop', prop: 'shadowOffsetY', value: Number(oy) || 0 });
        pendingOps.push({ kind: 'prop', prop: 'shadowBlur', value: Number(blur) || 0 });
        pendingOps.push({ kind: 'prop', prop: 'shadowColor', value: String(color || 'transparent') });
      });
      for (const m of [
        'fillRect', 'strokeRect', 'clearRect', 'beginPath', 'closePath',
        'moveTo', 'lineTo', 'arc', 'rect', 'quadraticCurveTo', 'bezierCurveTo',
        'fill', 'stroke', 'clip', 'save', 'restore', 'scale', 'rotate',
        'translate', 'fillText', 'strokeText', 'drawImage'
      ]) {
        wrapLegacyMethod(m, (...args) => pendingOps.push({ kind: 'call', method: m, args: args.map(serializeCanvasArg) }));
      }
      const origDraw = typeof legacyCtx.draw === 'function' ? legacyCtx.draw.bind(legacyCtx) : null;
      legacyCtx.draw = (reserve = false, callback) => {
        const res = origDraw ? origDraw(reserve, callback) : undefined;
        if (reserve) {
          rec.commands.push(...pendingOps);
        } else {
          rec.commands = [...pendingOps];
        }
        pendingOps = [];
        rec.revision += 1;
        session.__bumpRenderEpoch?.();
        return res;
      };
      return legacyCtx;
    };
    session.__legacyCanvasBridgePatched = true;
  }

  // Upgrade canvasToTempFilePath to support BOTH Canvas 2D (`option.canvas`) and legacy `option.canvasId`
  if (typeof session.canvasToTempFilePath === 'function' && !session.__canvas2dTempFilePatched) {
    const origCanvasToTemp = session.canvasToTempFilePath.bind(session);
    session.canvasToTempFilePath = (option = {}) => {
      if (option && option.canvas && typeof option.canvas.__getCanvasRecord === 'function') {
        const rec = option.canvas.__getCanvasRecord();
        const payload = rec.lastDataUrl
          ? rec.lastDataUrl
          : JSON.stringify({
              type: 'canvas-2d',
              id: rec.id,
              width: rec.width,
              height: rec.height,
              commandCount: rec.commands.length,
              revision: rec.revision
            });
        return {
          errMsg: 'canvasToTempFilePath:ok',
          tempFilePath: session.wxState.createTempFile(payload)
        };
      }
      return origCanvasToTemp(option);
    };
    session.__canvas2dTempFilePatched = true;
  }

  const wx = typeof session.getWx === 'function' ? session.getWx() : session.moduleLoader?.wx;
  if (wx) {
    if (typeof wx.createOffscreenCanvas !== 'function') {
      wx.createOffscreenCanvas = (opt = {}) => {
        const rec = createCanvasRecord({
          key: `offscreen:${registry.size + 1}`,
          type: opt.type || '2d',
          width: opt.width || 300,
          height: opt.height || 150
        });
        return rec.node;
      };
    }
  }
}
