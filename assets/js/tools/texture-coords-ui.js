/* AntigleForge — UI controller for Screenshot & Texture Coords Finder.
 * Uses TextureCoordsCore + same-origin Web Worker pool (texture-coords-worker.js).
 */
(function () {
  'use strict';

  var C = window.TextureCoordsCore;
  var ARROWS = ['↑', '→', '↓', '←'];
  var CORNER_LABELS = ['TL', 'TR', 'BR', 'BL'];

  var canvas = document.getElementById('tcfCanvas');
  var ctx = canvas.getContext('2d');
  var loupe = document.getElementById('tcfLoupe');
  var loupeCtx = loupe.getContext('2d');

  var state = {
    cols: 4,
    rows: 4,
    refX: 0,
    refZ: 0,
    imgCanvas: null,
    imgData: null,
    corners: [], // up to 4 points in image pixel space
    dragIdx: -1,
    refRGB: null, // optional custom 16x16 Float32Array
    refLabel: 'Self-ref cell',
    cells: [], // { dx, dz, v: null|0..3, conf: null|0..100, rgb: Float32Array|null }
    offsets: [],
    dirs: new Set([0, 90, 180, 270]),
    sideMode: false,
    workers: [],
    scanning: false,
    jobId: 0,
    drawScale: 1,
    drawOffX: 0,
    drawOffY: 0,
  };

  function el(id) { return document.getElementById(id); }

  function fmtNum(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
  }

  function showToast(msg) {
    if (window.AntigleForge && AntigleForge.showToast) AntigleForge.showToast(msg);
  }

  function copyText(text) {
    if (window.AntigleForge && AntigleForge.copyToClipboard) AntigleForge.copyToClipboard(text);
    else if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { showToast('Copied!'); }).catch(function () {});
  }

  // ---- Tabs ----
  document.querySelectorAll('.tcf-tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var tab = btn.dataset.tab;
      document.querySelectorAll('.tcf-tab').forEach(function (b) { b.classList.toggle('active', b === btn); });
      document.querySelectorAll('.tcf-pane').forEach(function (p) { p.classList.toggle('hidden', p.id !== 'tcf-pane-' + tab); });
    });
  });

  // ---- Grid setup ----
  function populateRefSelect() {
    var sel = el('tcfRefCell');
    sel.innerHTML = '';
    for (var dz = 0; dz < state.rows; dz++) {
      for (var dx = 0; dx < state.cols; dx++) {
        var opt = document.createElement('option');
        opt.value = dx + ',' + dz;
        opt.textContent = 'Cell (' + dx + ', ' + dz + ')';
        if (dx === state.refX && dz === state.refZ) opt.selected = true;
        sel.appendChild(opt);
      }
    }
  }

  function initGrid(cols, rows, preserve) {
    var old = new Map();
    if (preserve) state.cells.forEach(function (c) { old.set(c.dx + ',' + c.dz, c); });
    state.cols = Math.max(2, Math.min(7, cols));
    state.rows = Math.max(2, Math.min(7, rows));
    if (state.refX >= state.cols) state.refX = 0;
    if (state.refZ >= state.rows) state.refZ = 0;
    state.cells = [];
    for (var dz = 0; dz < state.rows; dz++) {
      for (var dx = 0; dx < state.cols; dx++) {
        var prev = old.get(dx + ',' + dz);
        state.cells.push(prev ? prev : { dx: dx, dz: dz, v: null, conf: null, rgb: null });
      }
    }
    populateRefSelect();
    renderGrid();
    renderCanvas();
    updateEntropy();
  }

  function drawRGBTile(targetCanvas, rgb, sz) {
    targetCanvas.width = sz;
    targetCanvas.height = sz;
    var c = targetCanvas.getContext('2d');
    var img = c.createImageData(sz, sz);
    for (var i = 0; i < sz * sz; i++) {
      img.data[i * 4] = Math.max(0, Math.min(255, Math.round(rgb[i * 3])));
      img.data[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + 1])));
      img.data[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(rgb[i * 3 + 2])));
      img.data[i * 4 + 3] = 255;
    }
    c.putImageData(img, 0, 0);
  }

  function renderGrid() {
    var wrap = el('tcfGrid');
    wrap.style.gridTemplateColumns = 'repeat(' + state.cols + ', 62px)';
    wrap.innerHTML = '';
    state.cells.forEach(function (cell) {
      var btn = document.createElement('button');
      btn.type = 'button';
      var cls = 'tcf-cell';
      if (cell.v === null) cls += ' unset';
      else if (cell.conf !== null) cls += cell.conf >= 65 ? ' conf-high' : ' conf-low';
      if (!state.refRGB && cell.dx === state.refX && cell.dz === state.refZ) cls += ' is-ref';
      btn.className = cls;

      if (cell.rgb) {
        var bg = document.createElement('canvas');
        drawRGBTile(bg, cell.rgb, 16);
        btn.appendChild(bg);
      }

      var xy = document.createElement('span');
      xy.className = 'xy';
      xy.textContent = cell.dx + ',' + cell.dz;
      btn.appendChild(xy);

      var ar = document.createElement('span');
      ar.className = 'ar';
      if (cell.v === null) ar.textContent = '·';
      else if (state.sideMode) ar.textContent = (cell.v & 1) ? '↔' : '↕';
      else ar.textContent = ARROWS[cell.v];
      btn.appendChild(ar);

      if (cell.v !== null && cell.conf !== null) {
        var cf = document.createElement('span');
        cf.className = 'cf';
        cf.textContent = cell.conf + '%';
        btn.appendChild(cf);
      }

      btn.addEventListener('click', function () {
        if (state.sideMode) {
          cell.v = cell.v === null ? 0 : ((cell.v & 1) === 0 ? 1 : null);
        } else {
          cell.v = cell.v === null ? 0 : (cell.v === 3 ? null : cell.v + 1);
        }
        cell.conf = null;
        renderGrid();
        updateEntropy();
      });
      btn.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        cell.v = null;
        cell.conf = null;
        renderGrid();
        updateEntropy();
      });
      wrap.appendChild(btn);
    });
  }

  // ---- Screenshot canvas + 4-corner homography overlay + loupe ----
  function imageToCanvas(pt) {
    return { x: state.drawOffX + pt.x * state.drawScale, y: state.drawOffY + pt.y * state.drawScale };
  }

  function canvasToImage(cx, cy) {
    if (!state.imgCanvas) return { x: 0, y: 0 };
    var x = (cx - state.drawOffX) / state.drawScale;
    var y = (cy - state.drawOffY) / state.drawScale;
    return {
      x: Math.max(0, Math.min(state.imgCanvas.width - 1, x)),
      y: Math.max(0, Math.min(state.imgCanvas.height - 1, y)),
    };
  }

  function renderCanvas() {
    var rect = canvas.getBoundingClientRect();
    var cw = Math.max(320, Math.round(rect.width || 900));
    var ch = state.imgCanvas ? Math.min(460, Math.max(260, Math.round((state.imgCanvas.height / state.imgCanvas.width) * cw))) : 280;
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    ctx.fillStyle = '#120b09';
    ctx.fillRect(0, 0, cw, ch);

    if (!state.imgCanvas) {
      ctx.fillStyle = 'rgba(255, 248, 235, 0.55)';
      ctx.font = '600 14px "Courier Prime", monospace';
      ctx.textAlign = 'center';
      ctx.fillText('Drop/Upload a Minecraft screenshot or click "Try Demo Screenshot"', cw / 2, ch / 2);
      el('tcfCornerStatus').textContent = 'Corners: 0 / 4';
      return;
    }

    var scale = Math.min(cw / state.imgCanvas.width, ch / state.imgCanvas.height);
    var dw = state.imgCanvas.width * scale;
    var dh = state.imgCanvas.height * scale;
    state.drawScale = scale;
    state.drawOffX = (cw - dw) / 2;
    state.drawOffY = (ch - dh) / 2;
    ctx.imageSmoothingEnabled = scale < 1.5;
    ctx.drawImage(state.imgCanvas, state.drawOffX, state.drawOffY, dw, dh);

    // Draw perspective grid if all 4 corners placed
    if (state.corners.length === 4) {
      try {
        var H = C.computeHomography(state.corners);
        ctx.strokeStyle = 'rgba(232, 179, 45, 0.85)';
        ctx.lineWidth = 1.4;
        for (var i = 0; i <= state.cols; i++) {
          var u = i / state.cols;
          var p0 = imageToCanvas(C.applyHomography(H, u, 0));
          var p1 = imageToCanvas(C.applyHomography(H, u, 1));
          ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
        }
        for (var j = 0; j <= state.rows; j++) {
          var v = j / state.rows;
          var q0 = imageToCanvas(C.applyHomography(H, 0, v));
          var q1 = imageToCanvas(C.applyHomography(H, 1, v));
          ctx.beginPath(); ctx.moveTo(q0.x, q0.y); ctx.lineTo(q1.x, q1.y); ctx.stroke();
        }
      } catch (e) {}
    } else if (state.corners.length >= 2) {
      ctx.strokeStyle = 'rgba(232, 179, 45, 0.8)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      state.corners.forEach(function (pt, idx) {
        var cp = imageToCanvas(pt);
        if (idx === 0) ctx.moveTo(cp.x, cp.y);
        else ctx.lineTo(cp.x, cp.y);
      });
      ctx.stroke();
    }

    // Draw corner handles
    state.corners.forEach(function (pt, idx) {
      var cp = imageToCanvas(pt);
      ctx.fillStyle = '#a6140e';
      ctx.strokeStyle = '#fff8eb';
      ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cp.x, cp.y, 9, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#fff8eb';
      ctx.font = '700 9px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(CORNER_LABELS[idx], cp.x, cp.y + 0.5);
    });

    el('tcfCornerStatus').textContent = 'Corners: ' + state.corners.length + ' / 4';
  }

  function updateLoupe(imgPt) {
    if (!state.imgCanvas) { loupe.classList.remove('show'); return; }
    loupe.classList.add('show');
    var srcSize = 28;
    loupeCtx.imageSmoothingEnabled = false;
    loupeCtx.fillStyle = '#000';
    loupeCtx.fillRect(0, 0, 116, 116);
    loupeCtx.drawImage(
      state.imgCanvas,
      imgPt.x - srcSize / 2, imgPt.y - srcSize / 2, srcSize, srcSize,
      0, 0, 116, 116
    );
    loupeCtx.strokeStyle = '#e8b32d';
    loupeCtx.lineWidth = 1.5;
    loupeCtx.beginPath();
    loupeCtx.moveTo(58, 44); loupeCtx.lineTo(58, 72);
    loupeCtx.moveTo(44, 58); loupeCtx.lineTo(72, 58);
    loupeCtx.stroke();
  }

  function getCanvasPos(ev) {
    var rect = canvas.getBoundingClientRect();
    return {
      x: (ev.clientX - rect.left) * (canvas.width / rect.width),
      y: (ev.clientY - rect.top) * (canvas.height / rect.height),
    };
  }

  canvas.addEventListener('pointerdown', function (ev) {
    if (!state.imgCanvas) return;
    var cp = getCanvasPos(ev);
    var ip = canvasToImage(cp.x, cp.y);
    // Hit test existing corners
    for (var i = 0; i < state.corners.length; i++) {
      var hc = imageToCanvas(state.corners[i]);
      if (Math.hypot(hc.x - cp.x, hc.y - cp.y) <= 15) {
        state.dragIdx = i;
        canvas.setPointerCapture(ev.pointerId);
        updateLoupe(state.corners[i]);
        return;
      }
    }
    if (state.corners.length < 4) {
      state.corners.push(ip);
      state.dragIdx = state.corners.length - 1;
      canvas.setPointerCapture(ev.pointerId);
      renderCanvas();
      updateLoupe(ip);
      if (state.corners.length === 4) {
        el('tcfStageStatus').textContent = '4 corners set! Click "Auto-Detect Rotations" (or drag any pin to fine-tune).';
      }
    }
  });

  canvas.addEventListener('pointermove', function (ev) {
    if (!state.imgCanvas) return;
    var cp = getCanvasPos(ev);
    var ip = canvasToImage(cp.x, cp.y);
    if (state.dragIdx >= 0) {
      state.corners[state.dragIdx] = ip;
      renderCanvas();
      updateLoupe(ip);
    } else if (state.corners.length < 4) {
      updateLoupe(ip);
    } else {
      loupe.classList.remove('show');
    }
  });

  canvas.addEventListener('pointerup', function () {
    state.dragIdx = -1;
    loupe.classList.remove('show');
  });
  canvas.addEventListener('pointerleave', function () {
    if (state.dragIdx < 0) loupe.classList.remove('show');
  });

  function loadImageElement(img, label) {
    var off = document.createElement('canvas');
    var maxW = 1280;
    var scale = img.width > maxW ? maxW / img.width : 1;
    off.width = Math.max(1, Math.round(img.width * scale));
    off.height = Math.max(1, Math.round(img.height * scale));
    var octx = off.getContext('2d');
    octx.drawImage(img, 0, 0, off.width, off.height);
    state.imgCanvas = off;
    state.imgData = octx.getImageData(0, 0, off.width, off.height);
    state.corners = [];
    renderCanvas();
    el('tcfStageStatus').textContent = label + ' loaded (' + off.width + '×' + off.height + '). Click 4 corners: TL → TR → BR → BL.';
  }

  function loadImageFromFile(file, cb) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () { URL.revokeObjectURL(url); cb(img); };
    img.onerror = function () { URL.revokeObjectURL(url); showToast('Could not read image'); };
    img.src = url;
  }

  el('tcfShotInput').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (f) loadImageFromFile(f, function (img) { loadImageElement(img, f.name); });
  });

  window.addEventListener('paste', function (e) {
    var items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (var i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.indexOf('image/') === 0) {
        var f = items[i].getAsFile();
        if (f) loadImageFromFile(f, function (img) { loadImageElement(img, 'Pasted screenshot'); });
        break;
      }
    }
  });

  function loadRefImage(img, label) {
    var c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    var rctx = c.getContext('2d');
    rctx.imageSmoothingEnabled = false;
    rctx.drawImage(img, 0, 0, 16, 16);
    var id = rctx.getImageData(0, 0, 16, 16).data;
    var rgb = new Float32Array(16 * 16 * 3);
    for (var i = 0; i < 256; i++) {
      rgb[i * 3] = id[i * 4];
      rgb[i * 3 + 1] = id[i * 4 + 1];
      rgb[i * 3 + 2] = id[i * 4 + 2];
    }
    state.refRGB = rgb;
    state.refLabel = label;
    if (el('tcfRefPhase')) el('tcfRefPhase').checked = false;
    el('tcfStageStatus').textContent = 'Reference texture loaded: ' + label;
    renderGrid();
  }

  el('tcfRefInput').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0];
    if (f) loadImageFromFile(f, function (img) { loadRefImage(img, f.name); });
  });

  el('tcfBundledStoneBtn').addEventListener('click', function () {
    var img = new Image();
    img.onload = function () { loadRefImage(img, 'stone.png'); };
    img.src = '../assets/images/blocks/stone.png';
  });

  el('tcfClearCornersBtn').addEventListener('click', function () {
    state.corners = [];
    renderCanvas();
    el('tcfStageStatus').textContent = 'Corners cleared. Click TL → TR → BR → BL.';
  });

  // ---- Auto-detect rotations using 4-corner homography + NCC ----
  function runAutoDetect() {
    if (!state.imgData || state.corners.length !== 4) {
      el('tcfStageStatus').textContent = 'Place all 4 corners first (TL → TR → BR → BL).';
      return;
    }
    try {
      var res = C.detectGridRotations(state.imgData, state.corners, state.cols, state.rows, {
        tileSize: 16,
        inset: 0.015,
        refX: state.refX,
        refZ: state.refZ,
        refRGB: state.refRGB,
      });
      var lowCount = 0;
      res.forEach(function (r) {
        var cell = state.cells.find(function (c) { return c.dx === r.dx && c.dz === r.dz; });
        if (cell) {
          cell.v = state.sideMode ? (r.rotation & 1) : r.rotation;
          cell.conf = r.confidence;
          cell.rgb = r.rgb;
          if (r.confidence < 65) lowCount++;
        }
      });
      renderGrid();
      updateEntropy();
      el('tcfStageStatus').textContent = 'Auto-detected ' + res.length + ' tiles (' + (state.refRGB ? state.refLabel : 'self-ref ' + state.refX + ',' + state.refZ) + ')' +
        (lowCount ? ' — check ' + lowCount + ' amber cell(s).' : ' — all crisp! Click Find Coordinates.');
    } catch (err) {
      el('tcfStageStatus').textContent = err.message || String(err);
    }
  }
  el('tcfAutoDetectBtn').addEventListener('click', runAutoDetect);

  // ---- Synthetic perspective-tilted demo screenshot (real Vanilla-3 patch at -360, 72, 130) ----
  el('tcfDemoBtn').addEventListener('click', function () {
    var secretX = -360, secretY = 72, secretZ = 130;
    var size = 4;
    var off = document.createElement('canvas');
    off.width = 760; off.height = 420;
    var dctx = off.getContext('2d');
    // Grass backdrop
    dctx.fillStyle = '#3b6427';
    dctx.fillRect(0, 0, off.width, off.height);
    for (var gy = 0; gy < off.height; gy += 10) {
      for (var gx = 0; gx < off.width; gx += 10) {
        var gh = (Math.imul(gx + 5, 374761393) ^ Math.imul(gy + 11, 668265263)) >>> 0;
        dctx.fillStyle = (gh & 3) === 0 ? '#467430' : ((gh & 3) === 1 ? '#325621' : '#3d6928');
        dctx.fillRect(gx, gy, 10, 10);
      }
    }

    // Build an asymmetric 16x16 dirt texture
    var baseDirt = new Float32Array(16 * 16 * 3);
    var pal = [[124, 87, 56], [107, 74, 47], [86, 58, 36], [143, 101, 68], [77, 51, 31]];
    for (var y = 0; y < 16; y++) {
      for (var x = 0; x < 16; x++) {
        var h = (Math.imul(x + 3, 374761393) ^ Math.imul(y + 7, 668265263)) >>> 0;
        h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
        var col = pal[h % pal.length];
        var k = (y * 16 + x) * 3;
        baseDirt[k] = col[0]; baseDirt[k + 1] = col[1]; baseDirt[k + 2] = col[2];
      }
    }
    // Distinct pebble cluster so rotation is unmistakable to NCC and human eyes
    var pebble = [[3,2,[208,186,162]],[4,2,[215,194,170]],[5,2,[190,168,144]],[3,3,[182,160,136]],[4,3,[205,180,155]],[11,10,[54,36,24]],[12,10,[48,30,20]],[11,11,[54,36,24]],[12,11,[60,40,26]],[12,12,[48,30,20]]];
    pebble.forEach(function (p) {
      var idx = (p[1] * 16 + p[0]) * 3;
      baseDirt[idx] = p[2][0]; baseDirt[idx + 1] = p[2][1]; baseDirt[idx + 2] = p[2][2];
    });

    // Perspective-project the 4x4 patch onto a tilted trapezoid
    var corners = [
      { x: 250, y: 80 },
      { x: 515, y: 92 },
      { x: 585, y: 345 },
      { x: 180, y: 332 },
    ];
    var H = C.computeHomography(corners);
    // Compute inverse homography (screen -> unit square) by mapping corners back to unit square
    var img = dctx.getImageData(0, 0, off.width, off.height);
    var tileRots = [];
    for (var dz = 0; dz < size; dz++) {
      for (var dx = 0; dx < size; dx++) {
        var idx = C.sampleTexture('Vanilla-3', secretX + dx, secretY, secretZ + dz, 16);
        tileRots.push(C.visibleFourWay('Vanilla-3', idx));
      }
    }
    var rotatedTiles = tileRots.map(function (r) { return C.rotateTileRGB(baseDirt, 16, r); });
    // Inverse of 3x3 matrix H
    var a=H[0],b=H[1],c=H[2],d=H[3],e=H[4],f=H[5],g=H[6],h=H[7],ii=H[8];
    var A = e*ii - f*h, B = -(d*ii - f*g), Cc = d*h - e*g;
    var D = -(b*ii - c*h), E = a*ii - c*g, F = -(a*h - b*g);
    var G = b*f - c*e, Hh = -(a*f - c*d), I = a*e - b*d;
    var det = a*A + b*B + c*Cc;
    // Adjugate transpose multiply for inverse(H)
    var inv = [A/det, D/det, G/det, B/det, E/det, Hh/det, Cc/det, F/det, I/det];
    for (var sy = 70; sy < 355; sy++) {
      for (var sx = 170; sx < 595; sx++) {
        var sw = inv[6]*sx + inv[7]*sy + inv[8];
        var su = (inv[0]*sx + inv[1]*sy + inv[2]) / sw;
        var sv = (inv[3]*sx + inv[4]*sy + inv[5]) / sw;
        if (su >= 0 && su < 1 && sv >= 0 && sv < 1) {
          var gx2 = su * size, gz2 = sv * size;
          var cx2 = Math.floor(gx2), cz2 = Math.floor(gz2);
          var tx = Math.floor((gx2 - cx2) * 16), ty = Math.floor((gz2 - cz2) * 16);
          var rgb = rotatedTiles[cz2 * size + cx2];
          var ti = (ty * 16 + tx) * 3;
          var di = (sy * off.width + sx) * 4;
          img.data[di] = rgb[ti]; img.data[di + 1] = rgb[ti + 1]; img.data[di + 2] = rgb[ti + 2]; img.data[di + 3] = 255;
        }
      }
    }
    dctx.putImageData(img, 0, 0);

    state.imgCanvas = off;
    state.imgData = img;
    state.refRGB = null;
    if (el('tcfRefPhase')) el('tcfRefPhase').checked = true;
    state.sideMode = false;
    el('tcfSideMode').checked = false;
    initGrid(4, 4, false);
    state.corners = corners;
    renderCanvas();

    el('tcfAlg').value = 'Vanilla-3';
    el('tcfErrTol').value = '0';
    el('tcfXMin').value = '-500'; el('tcfXMax').value = '500';
    el('tcfYMin').value = '60'; el('tcfYMax').value = '100';
    el('tcfZMin').value = '-500'; el('tcfZMax').value = '500';
    state.dirs = new Set([0, 90, 180, 270]);
    document.querySelectorAll('#tcfDirs .tcf-pill').forEach(function (p) { p.classList.add('on'); });

    runAutoDetect();
    el('tcfStageStatus').textContent = 'Demo tilted patch loaded (secret -360, 72, 130) & auto-detected! Click "Find Coordinates".';
  });

  // ---- Controls ----
  el('tcfCols').addEventListener('change', function (e) { initGrid(Number(e.target.value), state.rows, true); });
  el('tcfRows').addEventListener('change', function (e) { initGrid(state.cols, Number(e.target.value), true); });
  el('tcfRefCell').addEventListener('change', function (e) {
    var parts = e.target.value.split(',');
    state.refX = Number(parts[0]); state.refZ = Number(parts[1]);
    state.refRGB = null;
    if (el('tcfRefPhase')) el('tcfRefPhase').checked = true;
    renderGrid();
  });
  el('tcfClearGridBtn').addEventListener('click', function () { initGrid(state.cols, state.rows, false); });
  el('tcfSideMode').addEventListener('change', function (e) {
    state.sideMode = e.target.checked;
    state.cells.forEach(function (c) { if (c.v !== null && state.sideMode) c.v = c.v & 1; });
    renderGrid();
    updateEntropy();
  });

  document.querySelectorAll('#tcfDirs .tcf-pill').forEach(function (p) {
    p.addEventListener('click', function () {
      var d = Number(p.dataset.dir);
      if (state.dirs.has(d) && state.dirs.size > 1) state.dirs.delete(d);
      else state.dirs.add(d);
      p.classList.toggle('on', state.dirs.has(d));
      updateEntropy();
    });
  });

  function renderOffsets() {
    var list = el('tcfOffsetsList');
    list.innerHTML = '';
    state.offsets.forEach(function (o, i) {
      var row = document.createElement('div');
      row.className = 'tcf-off-row';
      function mkNum(val, title, cb) {
        var inp = document.createElement('input');
        inp.type = 'number'; inp.value = val; inp.title = title;
        inp.addEventListener('change', function () { cb(Math.trunc(Number(inp.value) || 0)); updateEntropy(); });
        return inp;
      }
      function mkNib(val, title, cb) {
        var inp = document.createElement('input');
        inp.type = 'text'; inp.value = val === null ? '*' : String(val); inp.title = title;
        inp.addEventListener('change', function () {
          var t = inp.value.trim();
          cb(t === '*' || t === '' ? null : Math.max(0, Math.min(15, Math.trunc(Number(t) || 0))));
          updateEntropy();
        });
        return inp;
      }
      var lbl1 = document.createElement('span'); lbl1.textContent = 'dX/dZ'; lbl1.style.fontSize = '0.75rem';
      var lbl2 = document.createElement('span'); lbl2.textContent = 'Nibs'; lbl2.style.fontSize = '0.75rem';
      var chkLbl = document.createElement('label'); chkLbl.style.fontSize = '0.75rem'; chkLbl.style.display = 'inline-flex'; chkLbl.style.alignItems = 'center'; chkLbl.style.gap = '4px';
      var chk = document.createElement('input'); chk.type = 'checkbox'; chk.checked = Boolean(o.dripstone);
      chk.addEventListener('change', function () { o.dripstone = chk.checked; updateEntropy(); });
      chkLbl.append(chk, document.createTextNode('dripstone'));
      var rm = document.createElement('button'); rm.type = 'button'; rm.className = 'tcf-mini-btn'; rm.textContent = 'Remove';
      rm.addEventListener('click', function () { state.offsets.splice(i, 1); renderOffsets(); updateEntropy(); });

      row.append(
        lbl1, mkNum(o.x, 'dX', function (v) { o.x = v; }), mkNum(o.z, 'dZ', function (v) { o.z = v; }),
        lbl2, mkNib(o.nibbles[0], 'X nibble', function (v) { o.nibbles[0] = v; }),
        mkNib(o.nibbles[1], 'Y nibble', function (v) { o.nibbles[1] = v; }),
        mkNib(o.nibbles[2], 'Z nibble', function (v) { o.nibbles[2] = v; }),
        chkLbl, rm
      );
      list.appendChild(row);
    });
  }
  el('tcfAddOffsetBtn').addEventListener('click', function () {
    state.offsets.push({ x: 0, y: 0, z: 0, nibbles: [null, null, null], dripstone: false });
    renderOffsets();
  });

  function buildConfig(algOverride, phaseOffset) {
    var alg = algOverride || el('tcfAlg').value;
    if (alg === 'AUTO') alg = 'Vanilla-3';
    var phase = phaseOffset || 0;
    var filter = state.cells.filter(function (c) { return c.v !== null; }).map(function (c) {
      return {
        x: c.dx, y: 0, z: c.dz,
        variant: state.sideMode ? (c.v & 1) : ((c.v + phase) & 3),
        kind: state.sideMode ? 'side' : 'top',
        face: state.sideMode ? 'north' : 'up',
      };
    });
    var offs = state.offsets.filter(function (o) { return o.nibbles.some(function (n) { return n !== null; }); });
    return {
      algorithm: alg,
      scanOrder: 'spiral',
      directions: Array.from(state.dirs).sort(function (a, b) { return a - b; }),
      xRange: [Math.trunc(Number(el('tcfXMin').value) || 0), Math.trunc(Number(el('tcfXMax').value) || 0)],
      yRange: [Math.trunc(Number(el('tcfYMin').value) || 0), Math.trunc(Number(el('tcfYMax').value) || 0)],
      zRange: [Math.trunc(Number(el('tcfZMin').value) || 0), Math.trunc(Number(el('tcfZMax').value) || 0)],
      errorTolerance: Math.max(0, Math.min(4, Math.trunc(Number(el('tcfErrTol').value) || 0))),
      filter: filter,
      offsets: offs,
    };
  }

  function updateEntropy() {
    var cfg = buildConfig('Vanilla-3');
    if (!cfg.filter.length && !cfg.offsets.length) {
      ['tcfStPos', 'tcfStBits', 'tcfStExp', 'tcfStUniq'].forEach(function (id) { el(id).textContent = '-'; el(id).className = 'v'; });
      return;
    }
    try {
      var e = C.computeEntropy(cfg);
      el('tcfStPos').textContent = fmtNum(e.positions);
      el('tcfStBits').textContent = e.effectiveBits + 'b';
      var expEl = el('tcfStExp');
      expEl.textContent = e.expectedFalsePositives < 0.001 ? e.expectedFalsePositives.toExponential(1) : e.expectedFalsePositives.toFixed(2);
      expEl.className = 'v ' + (e.expectedFalsePositives < 0.5 ? 'good' : (e.expectedFalsePositives < 5 ? 'warn' : 'bad'));
      var uEl = el('tcfStUniq');
      uEl.textContent = (e.uniqueChanceIfInside * 100).toFixed(1) + '%';
      uEl.className = 'v ' + (e.uniqueChanceIfInside > 0.7 ? 'good' : (e.uniqueChanceIfInside > 0.25 ? 'warn' : 'bad'));
    } catch (err) {}
  }
  ['tcfAlg', 'tcfErrTol', 'tcfXMin', 'tcfXMax', 'tcfYMin', 'tcfYMax', 'tcfZMin', 'tcfZMax'].forEach(function (id) {
    el(id).addEventListener('input', updateEntropy);
  });

  // ---- Multi-core Web Worker Scan ----
  function stopScan(reason) {
    state.jobId++;
    state.workers.forEach(function (w) { w.terminate(); });
    state.workers = [];
    state.scanning = false;
    el('tcfScanBtn').disabled = false;
    el('tcfStopBtn').disabled = true;
    if (reason) el('tcfProgText').textContent = reason;
  }
  el('tcfStopBtn').addEventListener('click', function () { stopScan('Scan stopped.'); });

  function buildTiles(xRange, zRange, side) {
    var tiles = [];
    for (var x = xRange[0]; x < xRange[1]; x += side) {
      var x1 = Math.min(x + side, xRange[1]);
      for (var z = zRange[0]; z < zRange[1]; z += side) {
        tiles.push({ x0: x, x1: x1, z0: z, z1: Math.min(z + side, zRange[1]) });
      }
    }
    var cx = (xRange[0] + xRange[1]) / 2, cz = (zRange[0] + zRange[1]) / 2;
    tiles.sort(function (a, b) {
      var da = Math.max(Math.abs((a.x0 + a.x1) / 2 - cx), Math.abs((a.z0 + a.z1) / 2 - cz));
      var db = Math.max(Math.abs((b.x0 + b.x1) / 2 - cx), Math.abs((b.z0 + b.z1) / 2 - cz));
      return da - db;
    });
    return tiles;
  }

  function appendMatch(m) {
    var out = el('tcfOut');
    if (out.dataset.empty === '1') { out.innerHTML = ''; out.dataset.empty = '0'; }
    var row = document.createElement('div');
    row.className = 'tcf-match';
    var yStr = m.y === null ? '?' : String(m.y);
    var label = document.createElement('span');
    label.textContent = m.algorithm + ' · X=' + m.x + ' Y=' + yStr + ' Z=' + m.z + ' (dir ' + m.direction + '°, err ' + m.mismatches + ')';
    var actions = document.createElement('div');
    actions.className = 'tcf-match-actions';
    var tpBtn = document.createElement('button');
    tpBtn.type = 'button'; tpBtn.className = 'tcf-mini-btn'; tpBtn.textContent = 'Copy /tp';
    tpBtn.addEventListener('click', function () { copyText('/tp @s ' + m.x + ' ' + (m.y === null ? '~' : m.y) + ' ' + m.z); });
    var link = document.createElement('a');
    link.className = 'tcf-mini-btn';
    link.href = './coordinate-converter.html';
    link.textContent = 'Converter';
    actions.append(tpBtn, link);
    row.append(label, actions);
    out.appendChild(row);
  }

  function runSingleAlgScan(alg, cfg, jobId, totalAlgLabel) {
    return new Promise(function (resolve) {
      var mode = cfg.offsets.length ? 'offset' : 'texture';
      var compiledDirs = cfg.directions.map(function (d) {
        return cfg.filter.length ? C.compileDirection(cfg.filter, alg, d) : { direction: d, constraints: [], forcedErrors: 0 };
      });
      var tasks = [];
      var totalWork = 0;
      var cores = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2));

      if (mode === 'texture') {
        var area = Math.max(1, (cfg.xRange[1] - cfg.xRange[0]) * (cfg.zRange[1] - cfg.zRange[0]));
        var side = Math.max(16, Math.min(256, Math.ceil(Math.sqrt(area / (cores * 12)))));
        tasks = buildTiles(cfg.xRange, cfg.zRange, side);
        totalWork = C.computeEntropy(cfg).positions;
      } else {
        var xSpan = Math.min(cfg.xRange[1] - cfg.xRange[0], 65536);
        var zSpan = Math.min(cfg.zRange[1] - cfg.zRange[0], 65536);
        var chunk = Math.max(1, Math.ceil(xSpan / (cores * 8)));
        for (var di = 0; di < compiledDirs.length; di++) {
          for (var x0 = 0; x0 < xSpan; x0 += chunk) tasks.push({ dirIdx: di, x0: x0, x1: Math.min(x0 + chunk, xSpan) });
        }
        totalWork = xSpan * zSpan * compiledDirs.length;
      }

      var workerCount = Math.min(cores, Math.max(1, tasks.length));
      var buckets = Array.from({ length: workerCount }, function () { return []; });
      tasks.forEach(function (t, i) { buckets[i % workerCount].push(t); });

      var scanned = 0, found = 0, doneCount = 0;
      var start = performance.now();
      state.workers = [];

      function finish() {
        state.workers.forEach(function (w) { w.terminate(); });
        state.workers = [];
        resolve({ found: found, scanned: scanned, ms: Math.round(performance.now() - start) });
      }

      for (var w = 0; w < workerCount; w++) {
        var worker = new Worker('../assets/js/tools/texture-coords-worker.js?v=1');
        state.workers.push(worker);
        worker.onmessage = function (ev) {
          var d = ev.data;
          if (d.jobId !== jobId) return;
          if (d.type === 'progress') {
            scanned += d.scanned;
            if (d.matches && d.matches.length) {
              d.matches.forEach(function (m) { found++; appendMatch(m); });
            }
            var pct = totalWork > 0 ? Math.min(100, (scanned / totalWork) * 100) : 100;
            var elapsed = Math.max(1, performance.now() - start);
            var rate = Math.round((scanned / elapsed) * 1000);
            el('tcfProgFill').style.width = pct.toFixed(1) + '%';
            el('tcfProgText').textContent = '[' + totalAlgLabel + '] ' + pct.toFixed(1) + '% · ' + fmtNum(scanned) + '/' + fmtNum(totalWork) + ' · ' + fmtNum(rate) + '/s · ' + found + ' match(es)';
          } else if (d.type === 'done') {
            doneCount++;
            if (doneCount === workerCount) finish();
          } else if (d.type === 'error') {
            el('tcfProgText').textContent = 'Error: ' + d.message;
            doneCount = workerCount;
            finish();
          }
        };
        worker.onerror = function (err) {
          el('tcfProgText').textContent = 'Worker error: ' + (err.message || 'failed to start');
          finish();
        };
        worker.postMessage({
          jobId: jobId,
          mode: mode,
          algorithm: alg,
          errorTolerance: cfg.errorTolerance,
          xRange: cfg.xRange,
          yRange: cfg.yRange,
          zRange: cfg.zRange,
          compiledDirs: compiledDirs,
          offsets: cfg.offsets,
          tasks: buckets[w],
          maxMatches: 30,
        });
      }
    });
  }

  el('tcfScanBtn').addEventListener('click', async function () {
    var baseAlg = el('tcfAlg').value;
    var cfgCheck = buildConfig('Vanilla-3');
    if (!cfgCheck.filter.length && !cfgCheck.offsets.length) {
      el('tcfProgText').textContent = 'Add at least one block rotation or click "Try Demo Screenshot".';
      return;
    }
    if (cfgCheck.xRange[0] >= cfgCheck.xRange[1] || cfgCheck.yRange[0] >= cfgCheck.yRange[1] || cfgCheck.zRange[0] >= cfgCheck.zRange[1]) {
      el('tcfProgText').textContent = 'Each range start must be smaller than its end.';
      return;
    }

    stopScan();
    var jobId = ++state.jobId;
    state.scanning = true;
    el('tcfScanBtn').disabled = true;
    el('tcfStopBtn').disabled = false;
    el('tcfProgFill').style.width = '0%';
    var out = el('tcfOut');
    out.innerHTML = '';
    out.dataset.empty = '1';

    var algs = baseAlg === 'AUTO' ? C.ALGORITHMS.slice() : [baseAlg];
    var usePhases = el('tcfRefPhase') && el('tcfRefPhase').checked && !state.sideMode && cfgCheck.filter.length > 0;
    var phases = usePhases ? [0, 1, 2, 3] : [0];
    var totalFound = 0, totalMs = 0;
    for (var i = 0; i < algs.length; i++) {
      var alg = algs[i];
      for (var pIdx = 0; pIdx < phases.length; pIdx++) {
        if (state.jobId !== jobId) return;
        var ph = phases[pIdx];
        var label = usePhases ? (alg + ' · phase ' + (ph * 90) + '°') : alg;
        var res = await runSingleAlgScan(alg, buildConfig(alg, ph), jobId, label);
        if (state.jobId !== jobId) return;
        totalFound += res.found;
        totalMs += res.ms;
        if (baseAlg === 'AUTO' && totalFound > 0) break;
      }
      if (baseAlg === 'AUTO' && totalFound > 0) break;
    }
    state.scanning = false;
    el('tcfScanBtn').disabled = false;
    el('tcfStopBtn').disabled = true;
    el('tcfProgFill').style.width = '100%';
    el('tcfProgText').textContent = 'Done in ' + (totalMs / 1000).toFixed(2) + 's · ' + totalFound + ' match(es) found.';
    if (!totalFound) {
      out.innerHTML = '';
      var span = document.createElement('span');
      span.style.opacity = '0.8';
      span.textContent = 'No match in this range. Try "Auto-Try All 5 Versions", set "Errors OK = 1", widen X/Y/Z, or skip amber tiles.';
      out.appendChild(span);
    }
  });

  // ---- Export .conf ----
  el('tcfExportBtn').addEventListener('click', function () {
    var cfg = buildConfig(el('tcfAlg').value === 'AUTO' ? 'Vanilla-3' : el('tcfAlg').value);
    var text = C.serializeConfig(cfg);
    var blob = new Blob([text], { type: 'text/plain' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'coordsfinder.conf';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 500);
    showToast('Exported coordsfinder.conf');
  });

  // ---- Lookup Tab ----
  function renderLookup() {
    var x = Math.trunc(Number(el('lkX').value) || 0);
    var y = Math.trunc(Number(el('lkY').value) || 0);
    var z = Math.trunc(Number(el('lkZ').value) || 0);
    var wrap = el('lkTableWrap');
    wrap.innerHTML = '';
    var table = document.createElement('table');
    table.className = 'tcf-table';
    table.innerHTML = '<thead><tr><th>Algorithm</th><th>Model #</th><th>Top Rotation</th><th>Side</th><th>Netherrack Faces</th></tr></thead>';
    var tbody = document.createElement('tbody');
    C.ALGORITHMS.forEach(function (alg) {
      var idx = C.sampleTexture(alg, x, y, z, 16);
      var v4 = C.visibleFourWay(alg, idx);
      var nr = C.NETHERRACK_FACE_ROTATIONS[idx];
      var tr = document.createElement('tr');
      [
        alg,
        String(idx),
        ARROWS[v4] + ' ' + v4 + ' (' + (v4 * 90) + '°)',
        String(v4 & 1),
        'U:' + nr[0] + ' D:' + nr[1] + ' N:' + nr[2] + ' S:' + nr[3] + ' E:' + nr[4] + ' W:' + nr[5],
      ].forEach(function (val) {
        var td = document.createElement('td');
        td.textContent = val;
        tr.appendChild(td);
      });
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    var nibs = C.sampleOffsetNibbles(x, z);
    var p = document.createElement('p');
    p.className = 'tcf-hint';
    p.style.marginTop = '10px';
    p.textContent = 'Plant/flower/dripstone offset (Y-independent, uses X=' + x + ', Z=' + z + '): nibbles [' + nibs.join(', ') + '] · dx=' + C.nibbleToDisplacement(nibs[0], false).toFixed(4) + ', dz=' + C.nibbleToDisplacement(nibs[2], false).toFixed(4) + ' (dripstone: ' + C.nibbleToDisplacement(nibs[0], true).toFixed(4) + ', ' + C.nibbleToDisplacement(nibs[2], true).toFixed(4) + ')';
    wrap.appendChild(p);
  }
  el('lkBtn').addEventListener('click', renderLookup);

  // ---- Responsive redraw ----
  window.addEventListener('resize', renderCanvas);

  initGrid(4, 4, false);
  renderOffsets();
  renderLookup();
})();
