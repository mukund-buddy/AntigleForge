/*
 * repair-ui.js — UI controller for Bedrock Chunk Repair.
 * Strict XSS hygiene: NO innerHTML for dynamic data (textContent only).
 * All heavy parsing/compaction/verification runs in ./assets/js/chunk-repair-worker.js.
 */
(function () {
  'use strict';

  var MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
  var WARN_UPLOAD_BYTES = 256 * 1024 * 1024;
  var DIM_NAMES = { 0: 'Overworld', 1: 'Nether', 2: 'End' };

  var S = {
    phase: 'upload', // upload | scanning | review | processing | done | error
    worker: null,
    scan: null,
    chunkById: new Map(),
    holeById: new Map(),
    chunksByDim: { 0: [], 1: [], 2: [] },
    holesByDim: { 0: [], 1: [], 2: [] },
    activeDim: 0,
    mode: 1, // 1 | 2 | 3
    includeSuspected: false,
    includeBrokenInMode2: false,
    selectedDims: { 0: true, 1: true, 2: true },
    protectedIds: new Set(),
    zonesByDim: { 0: [], 1: [], 2: [] },
    marginChunks: 1,
    confirmChecked: false,
    confirmResetText: '',
    selectedChunkId: null,
    // Camera state per dimension
    cam: { x: 0, z: 0, cell: 12 },
    pointer: { active: false, moved: false, startX: 0, startY: 0, origCamX: 0, origCamZ: 0, pts: new Map(), pinchDist: 0, pinchCell: 12 },
    // Progress
    progress: { step: '', pct: 0, done: 0, total: 0, remaining: 0, brokenFound: 0, brokenReset: 0, elapsedMs: 0, etaMs: null, dimension: '', message: '' },
    output: null, // { fileName, blob, summary, tableCount, verification, elapsedMs, outputBytes }
    errorMessage: '',
    activeBlobUrl: null
  };

  function $(id) { return document.getElementById(id); }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        var v = attrs[k];
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v === true ? '' : String(v));
      });
    }
    if (children) {
      children.forEach(function (c) {
        if (c === null || c === undefined || c === false) return;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      });
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function fmtBytes(n) {
    if (!isFinite(n) || n < 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  }

  function fmtDuration(ms) {
    if (ms === null || ms === undefined || !isFinite(ms) || ms < 0) return '—';
    var sec = Math.floor(ms / 1000);
    if (sec < 60) return sec + 's';
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return m + 'm ' + (s < 10 ? '0' : '') + s + 's';
  }

  function setStatus(msg) {
    var sr = $('crLiveStatus');
    if (sr) sr.textContent = msg;
  }

  function revokeOutputUrl() {
    if (S.activeBlobUrl) {
      URL.revokeObjectURL(S.activeBlobUrl);
      S.activeBlobUrl = null;
    }
  }

  function safeZoneNormalized(z, margin) {
    var m = Math.max(0, Math.floor(Number(margin) || 0));
    var minBX = Math.min(Math.floor(Number(z.x1)), Math.floor(Number(z.x2)));
    var maxBX = Math.max(Math.floor(Number(z.x1)), Math.floor(Number(z.x2)));
    var minBZ = Math.min(Math.floor(Number(z.z1)), Math.floor(Number(z.z2)));
    var maxBZ = Math.max(Math.floor(Number(z.z1)), Math.floor(Number(z.z2)));
    return {
      minCX: Math.floor(minBX / 16) - m,
      maxCX: Math.floor(maxBX / 16) + m,
      minCZ: Math.floor(minBZ / 16) - m,
      maxCZ: Math.floor(maxBZ / 16) + m
    };
  }

  function isChunkInZones(cx, cz, zones, margin) {
    for (var i = 0; i < zones.length; i++) {
      var nz = safeZoneNormalized(zones[i], margin);
      if (cx >= nz.minCX && cx <= nz.maxCX && cz >= nz.minCZ && cz <= nz.maxCZ) return true;
    }
    return false;
  }

  function computePreviewStats() {
    var affected = 0;
    var brokenAffected = 0;
    var suspectedAffected = 0;
    var skippedProtected = 0;
    var resetSet = new Set();
    var missingZoneDims = [];

    [0, 1, 2].forEach(function (d) {
      if (S.mode === 3 && S.selectedDims[d] && S.zonesByDim[d].length === 0) {
        missingZoneDims.push(DIM_NAMES[d]);
      }
    });

    if (S.scan) {
      S.scan.chunks.forEach(function (c) {
        if (!S.selectedDims[c.dim]) return;
        var want = false;
        if (S.mode === 1) want = (c.status === 'broken');
        else if (S.mode === 2) want = (c.status === 'broken' && S.includeBrokenInMode2) || (c.buildClass === 'explored');
        else if (S.mode === 3) {
          var zl = S.zonesByDim[c.dim] || [];
          want = zl.length > 0 && !isChunkInZones(c.x, c.z, zl, S.marginChunks);
        }
        if (want) {
          if (S.protectedIds.has(c.id)) {
            skippedProtected += 1;
          } else {
            resetSet.add(c.id);
            affected += 1;
            if (c.status === 'broken') brokenAffected += 1;
          }
        }
      });

      if (S.mode === 1 && S.includeSuspected) {
        S.scan.suspectedHoles.forEach(function (h) {
          if (S.selectedDims[h.dim] && !S.protectedIds.has(h.id)) suspectedAffected += 1;
        });
      }
    }

    var outsideWarnings = [];
    if (S.mode === 3 && S.scan) {
      if (S.scan.spawn && S.selectedDims[0] && S.zonesByDim[0].length > 0) {
        var spCX = Math.floor(S.scan.spawn.x / 16);
        var spCZ = Math.floor(S.scan.spawn.z / 16);
        if (!isChunkInZones(spCX, spCZ, S.zonesByDim[0], S.marginChunks)) {
          outsideWarnings.push('World spawn (' + S.scan.spawn.x + ', ' + S.scan.spawn.z + ' — chunk ' + spCX + ', ' + spCZ + ') is OUTSIDE every Overworld Safe Zone.');
        }
      }
      if (S.scan.player && S.selectedDims[S.scan.player.dim] && (S.zonesByDim[S.scan.player.dim] || []).length > 0) {
        var pDim = S.scan.player.dim;
        var pCX = Math.floor(S.scan.player.x / 16);
        var pCZ = Math.floor(S.scan.player.z / 16);
        if (!isChunkInZones(pCX, pCZ, S.zonesByDim[pDim], S.marginChunks)) {
          outsideWarnings.push('Player position in ' + (DIM_NAMES[pDim] || ('dim ' + pDim)) + ' (' + Math.floor(S.scan.player.x) + ', ' + Math.floor(S.scan.player.z) + ' — chunk ' + pCX + ', ' + pCZ + ') is OUTSIDE every Safe Zone.');
        }
      }
    }

    return {
      affected: affected,
      brokenAffected: brokenAffected,
      suspectedAffected: suspectedAffected,
      skippedProtected: skippedProtected,
      resetSet: resetSet,
      missingZoneDims: missingZoneDims,
      outsideWarnings: outsideWarnings
    };
  }

  /* --------------------------------------------------- Worker management */

  function ensureWorker() {
    if (S.worker) return S.worker;
    var w = new Worker('./assets/js/chunk-repair-worker.js?v=1');
    w.onmessage = onWorkerMessage;
    w.onerror = function (err) {
      S.phase = 'error';
      S.errorMessage = 'Background worker failed: ' + (err.message || 'unknown error');
      render();
    };
    S.worker = w;
    return w;
  }

  function resetAll() {
    revokeOutputUrl();
    if (S.worker) {
      try { S.worker.postMessage({ type: 'reset' }); } catch (e) {}
    }
    S.phase = 'upload';
    S.scan = null;
    S.chunkById = new Map();
    S.holeById = new Map();
    S.chunksByDim = { 0: [], 1: [], 2: [] };
    S.holesByDim = { 0: [], 1: [], 2: [] };
    S.activeDim = 0;
    S.mode = 1;
    S.includeSuspected = false;
    S.includeBrokenInMode2 = false;
    S.selectedDims = { 0: true, 1: true, 2: true };
    S.protectedIds = new Set();
    S.zonesByDim = { 0: [], 1: [], 2: [] };
    S.marginChunks = 1;
    S.confirmChecked = false;
    S.confirmResetText = '';
    S.selectedChunkId = null;
    S.output = null;
    S.errorMessage = '';
    render();
    var fi = $('crFileInput');
    if (fi) fi.value = '';
  }

  function onWorkerMessage(ev) {
    var msg = ev.data || {};
    if (msg.type === 'progress') {
      S.progress = msg;
      updateProgressDOM();
      return;
    }
    if (msg.type === 'cancelled') {
      if (msg.phase === 'scan') {
        S.phase = 'upload';
        setStatus('Scan cancelled.');
      } else {
        S.phase = 'review';
        setStatus('Repair cancelled.');
      }
      render();
      return;
    }
    if (msg.type === 'error') {
      S.phase = 'error';
      S.errorMessage = msg.message || 'Operation failed.';
      setStatus('Error: ' + S.errorMessage);
      render();
      return;
    }
    if (msg.type === 'scan-ok') {
      S.scan = msg.result;
      S.chunkById = new Map();
      S.holeById = new Map();
      S.chunksByDim = { 0: [], 1: [], 2: [] };
      S.holesByDim = { 0: [], 1: [], 2: [] };
      S.scan.chunks.forEach(function (c) {
        S.chunkById.set(c.id, c);
        if (S.chunksByDim[c.dim]) S.chunksByDim[c.dim].push(c);
      });
      S.scan.suspectedHoles.forEach(function (h) {
        S.holeById.set(h.id, h);
        if (S.holesByDim[h.dim]) S.holesByDim[h.dim].push(h);
      });
      // Pick first dimension with saved chunks (prefer Overworld)
      S.activeDim = [0, 1, 2].find(function (d) { return S.chunksByDim[d].length > 0; }) || 0;
      S.selectedDims = {
        0: S.chunksByDim[0].length > 0,
        1: S.chunksByDim[1].length > 0,
        2: S.chunksByDim[2].length > 0
      };
      S.phase = 'review';
      fitCamera();
      setStatus('Scan complete. ' + S.scan.chunks.length + ' saved chunks found.');
      render();
      return;
    }
    if (msg.type === 'process-ok') {
      revokeOutputUrl();
      var blob = new Blob([msg.buffer], { type: 'application/octet-stream' });
      S.output = {
        fileName: msg.fileName,
        blob: blob,
        summary: msg.summary,
        tableCount: msg.tableCount,
        verification: msg.verification,
        elapsedMs: msg.elapsedMs,
        outputBytes: msg.outputBytes
      };
      S.activeBlobUrl = URL.createObjectURL(blob);
      S.phase = 'done';
      setStatus('Repair complete and verified. Ready to download.');
      render();
    }
  }

  function startScanFile(file) {
    if (!file) return;
    if (!/\.(mcworld|mctemplate|zip)$/i.test(file.name)) {
      S.phase = 'error';
      S.errorMessage = 'Please select a .mcworld, .mctemplate, or .zip Bedrock world archive.';
      render();
      return;
    }
    if (file.size === 0) {
      S.phase = 'error';
      S.errorMessage = 'That file is empty (0 bytes).';
      render();
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      S.phase = 'error';
      S.errorMessage = 'That file is ' + fmtBytes(file.size) + ', which exceeds the 512 MB browser safety limit.';
      render();
      return;
    }
    revokeOutputUrl();
    S.phase = 'scanning';
    S.errorMessage = '';
    S.progress = { step: 'reading', pct: 1, done: 0, total: 0, remaining: 0, brokenFound: 0, brokenReset: 0, elapsedMs: 0, etaMs: null, dimension: '', message: 'Loading file into memory…' };
    render();
    setStatus('Scanning ' + file.name + '…');

    file.arrayBuffer().then(function (buf) {
      var w = ensureWorker();
      w.postMessage({ type: 'scan', buffer: buf, fileName: file.name }, [buf]);
    }).catch(function (err) {
      S.phase = 'error';
      S.errorMessage = 'Could not read the selected file: ' + (err.message || err);
      render();
    });
  }

  function startProcess() {
    var preview = computePreviewStats();
    if (S.mode === 3 && preview.missingZoneDims.length) return;
    if (!S.confirmChecked) return;
    if (S.mode === 3 && S.confirmResetText.trim() !== 'RESET') return;

    S.phase = 'processing';
    S.progress = { step: 'repairing', pct: 1, done: 0, total: S.scan.chunks.length, remaining: S.scan.chunks.length, brokenFound: 0, brokenReset: 0, elapsedMs: 0, etaMs: null, dimension: '', message: 'Starting repair…' };
    render();
    setStatus('Processing chunk reset…');

    var dims = [0, 1, 2].filter(function (d) { return S.selectedDims[d]; });
    ensureWorker().postMessage({
      type: 'process',
      config: {
        mode: S.mode,
        dimensions: dims,
        protectedIds: Array.from(S.protectedIds),
        includeSuspected: S.includeSuspected,
        includeBrokenInMode2: S.includeBrokenInMode2,
        zonesByDim: S.zonesByDim,
        marginChunks: S.marginChunks
      }
    });
  }

  function cancelActiveJob() {
    if (S.worker) S.worker.postMessage({ type: 'cancel' });
    setStatus('Cancelling…');
  }

  /* --------------------------------------------------- Reports download */

  function buildReportObject() {
    var sc = S.scan;
    var out = S.output;
    return {
      tool: 'AntigleForge Bedrock Chunk Repair',
      generatedAt: new Date().toISOString(),
      sourceFile: sc.fileName,
      worldName: sc.worldName,
      gameVersion: sc.gameVersion,
      sourceBytes: sc.zipBytes,
      expandedBytes: sc.expandedBytes,
      manifestName: sc.manifestName,
      fatalDatabaseStructureDamage: sc.fatalStructure,
      databaseIssues: sc.dbIssues,
      orphanDatabaseFiles: sc.orphanFiles,
      dimensionSummaries: sc.dimSummaries,
      globalKeysPreserved: sc.globalKeyCount,
      sharedActors: sc.sharedActorCount,
      danglingActorRefs: sc.danglingActorRefs,
      modeUsed: S.mode,
      protectedChunkCount: S.protectedIds.size,
      zonesByDim: S.mode === 3 ? S.zonesByDim : undefined,
      marginChunks: S.mode === 3 ? S.marginChunks : undefined,
      repairSummary: out ? out.summary : null,
      outputFile: out ? out.fileName : null,
      outputBytes: out ? out.outputBytes : null,
      outputTables: out ? out.tableCount : null,
      roundTripVerification: out ? out.verification : null
    };
  }

  function downloadText(text, fileName, mime) {
    var blob = new Blob([text], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function formatTextReport(obj) {
    var lines = [
      'AntigleForge — Bedrock Chunk Repair Report',
      '==========================================',
      'Generated: ' + obj.generatedAt,
      'Source file: ' + obj.sourceFile,
      'World name: ' + (obj.worldName || 'Unknown'),
      'Game version: ' + (obj.gameVersion || 'Unknown'),
      'Manifest: ' + obj.manifestName,
      'Database structure damaged: ' + (obj.fatalDatabaseStructureDamage ? 'YES' : 'No'),
      ''
    ];
    if (obj.databaseIssues && obj.databaseIssues.length) {
      lines.push('Database Issues:');
      obj.databaseIssues.forEach(function (iss) {
        lines.push('  - [' + iss.severity + '] ' + iss.file + ': ' + iss.message);
      });
      lines.push('');
    }
    [0, 1, 2].forEach(function (d) {
      var ds = obj.dimensionSummaries[d];
      if (!ds) return;
      lines.push(ds.name + ': ' + ds.total + ' saved, ' + ds.healthy + ' healthy, ' + ds.broken + ' broken, ' + ds.suspectedHoles + ' suspected holes (built~' + ds.built + ', explored~' + ds.explored + ', uncertain~' + ds.uncertain + ')');
    });
    if (obj.repairSummary) {
      var rs = obj.repairSummary;
      lines.push('');
      lines.push('Repair Summary (Mode ' + obj.modeUsed + '):');
      lines.push('  Chunks reset: ' + rs.chunksReset + ' (broken: ' + rs.brokenReset + ')');
      lines.push('  Chunks protected/skipped: ' + rs.skippedProtected);
      lines.push('  Chunk records removed: ' + rs.deletedChunkRecords);
      lines.push('  digp entries removed: ' + rs.deletedDigp);
      lines.push('  actorprefix entities removed: ' + rs.deletedActors + ' (shared kept: ' + rs.preservedSharedActors + ')');
      lines.push('  Global keys kept: ' + rs.preservedGlobal);
      lines.push('  Output file: ' + obj.outputFile + ' (' + fmtBytes(obj.outputBytes) + ', ' + obj.outputTables + ' SSTables)');
      lines.push('  Round-trip verification: ' + (obj.roundTripVerification && obj.roundTripVerification.ok ? 'PASSED' : 'FAILED'));
    }
    return lines.join('\n') + '\n';
  }

  /* --------------------------------------------------- 2D Canvas map */

  function fitCamera() {
    var list = S.chunksByDim[S.activeDim] || [];
    if (!list.length) {
      S.cam = { x: 0, z: 0, cell: 12 };
      return;
    }
    var minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.x < minX) minX = c.x;
      if (c.x > maxX) maxX = c.x;
      if (c.z < minZ) minZ = c.z;
      if (c.z > maxZ) maxZ = c.z;
    }
    var canvas = $('crCanvas');
    var w = (canvas && canvas.clientWidth) || 640;
    var h = (canvas && canvas.clientHeight) || 400;
    var spanX = Math.max(1, maxX - minX + 3);
    var spanZ = Math.max(1, maxZ - minZ + 3);
    S.cam.x = (minX + maxX) / 2;
    S.cam.z = (minZ + maxZ) / 2;
    S.cam.cell = Math.max(3, Math.min(36, Math.floor(Math.min(w / spanX, h / spanZ))));
  }

  function screenToChunk(px, py, canvas) {
    var w = canvas.clientWidth || canvas.width;
    var h = canvas.clientHeight || canvas.height;
    var cx = Math.floor((px - w / 2) / S.cam.cell + S.cam.x + 0.5);
    var cz = Math.floor((py - h / 2) / S.cam.cell + S.cam.z + 0.5);
    return { x: cx, z: cz };
  }

  function drawMap() {
    var canvas = $('crCanvas');
    if (!canvas || !S.scan) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = canvas.clientWidth || 640;
    var h = canvas.clientHeight || 400;
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0b0806';
    ctx.fillRect(0, 0, w, h);

    var cell = S.cam.cell;
    var minVisX = Math.floor((-w / 2) / cell + S.cam.x) - 1;
    var maxVisX = Math.ceil((w / 2) / cell + S.cam.x) + 1;
    var minVisZ = Math.floor((-h / 2) / cell + S.cam.z) - 1;
    var maxVisZ = Math.ceil((h / 2) / cell + S.cam.z) + 1;

    // Subtle chunk grid when zoomed in
    if (cell >= 10) {
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      for (var gx = minVisX; gx <= maxVisX; gx++) {
        var sx = Math.round((gx - 0.5 - S.cam.x) * cell + w / 2) + 0.5;
        ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, h); ctx.stroke();
      }
      for (var gz = minVisZ; gz <= maxVisZ; gz++) {
        var sy = Math.round((gz - 0.5 - S.cam.z) * cell + h / 2) + 0.5;
        ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(w, sy); ctx.stroke();
      }
    }

    var preview = computePreviewStats();
    var resetSet = preview.resetSet;
    var list = S.chunksByDim[S.activeDim] || [];

    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c.x < minVisX || c.x > maxVisX || c.z < minVisZ || c.z > maxVisZ) continue;
      var x = (c.x - 0.5 - S.cam.x) * cell + w / 2;
      var y = (c.z - 0.5 - S.cam.z) * cell + h / 2;

      var fill = '#2e7d32'; // healthy
      if (c.status === 'broken') {
        fill = '#dc2626';
      } else if (S.mode === 2) {
        if (c.buildClass === 'built') fill = '#2563eb';
        else if (c.buildClass === 'uncertain') fill = '#ca8a04';
        else fill = '#15803d';
      }
      ctx.fillStyle = fill;
      ctx.fillRect(x + 0.5, y + 0.5, Math.max(1, cell - 1), Math.max(1, cell - 1));

      if (c.status === 'broken' && cell >= 6) {
        ctx.strokeStyle = '#fecaca';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(x + 1.5, y + 1.5);
        ctx.lineTo(x + cell - 1.5, y + cell - 1.5);
        ctx.stroke();
      }

      if (resetSet.has(c.id)) {
        ctx.fillStyle = 'rgba(190, 18, 60, 0.52)';
        ctx.fillRect(x + 0.5, y + 0.5, Math.max(1, cell - 1), Math.max(1, cell - 1));
        if (cell >= 6) {
          ctx.strokeStyle = '#fda4af';
          ctx.lineWidth = 1.3;
          ctx.beginPath();
          ctx.moveTo(x + 2, y + 2);
          ctx.lineTo(x + cell - 2, y + cell - 2);
          ctx.moveTo(x + cell - 2, y + 2);
          ctx.lineTo(x + 2, y + cell - 2);
          ctx.stroke();
        }
      }

      if (S.protectedIds.has(c.id)) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = cell >= 8 ? 2 : 1;
        ctx.strokeRect(x + 1, y + 1, Math.max(1, cell - 2), Math.max(1, cell - 2));
      }

      if (S.selectedChunkId === c.id) {
        ctx.strokeStyle = '#fde047';
        ctx.lineWidth = 2;
        ctx.strokeRect(x, y, cell, cell);
      }
    }

    // Suspected holes (amber hollow dashed box)
    var holes = S.holesByDim[S.activeDim] || [];
    ctx.save();
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.5;
    if (cell >= 7) ctx.setLineDash([3, 2]);
    for (var hi = 0; hi < holes.length; hi++) {
      var hole = holes[hi];
      if (hole.x < minVisX || hole.x > maxVisX || hole.z < minVisZ || hole.z > maxVisZ) continue;
      var hx = (hole.x - 0.5 - S.cam.x) * cell + w / 2;
      var hy = (hole.z - 0.5 - S.cam.z) * cell + h / 2;
      ctx.strokeRect(hx + 1, hy + 1, Math.max(2, cell - 2), Math.max(2, cell - 2));
    }
    ctx.restore();

    // Safe Zones (Mode 3)
    if (S.mode === 3) {
      var zones = S.zonesByDim[S.activeDim] || [];
      ctx.save();
      zones.forEach(function (z) {
        var nz = safeZoneNormalized(z, S.marginChunks);
        var zx1 = (nz.minCX - 0.5 - S.cam.x) * cell + w / 2;
        var zy1 = (nz.minCZ - 0.5 - S.cam.z) * cell + h / 2;
        var zw = (nz.maxCX - nz.minCX + 1) * cell;
        var zh = (nz.maxCZ - nz.minCZ + 1) * cell;
        ctx.fillStyle = 'rgba(232, 179, 45, 0.14)';
        ctx.fillRect(zx1, zy1, zw, zh);
        ctx.strokeStyle = '#e8b32d';
        ctx.lineWidth = 2;
        ctx.strokeRect(zx1, zy1, zw, zh);
      });
      ctx.restore();
    }

    // Spawn & Player markers
    function drawMarker(cx, cz, color, label) {
      var mx = (cx - S.cam.x) * cell + w / 2;
      var my = (cz - S.cam.z) * cell + h / 2;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(mx, my, Math.max(4, Math.min(8, cell * 0.4)), 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 10px monospace';
      ctx.fillText(label, mx + 7, my + 3);
    }
    if (S.activeDim === 0 && S.scan.spawn) {
      drawMarker(Math.floor(S.scan.spawn.x / 16), Math.floor(S.scan.spawn.z / 16), '#a855f7', 'SPAWN');
    }
    if (S.scan.player && S.scan.player.dim === S.activeDim) {
      drawMarker(Math.floor(S.scan.player.x / 16), Math.floor(S.scan.player.z / 16), '#facc15', 'PLAYER');
    }
  }

  function bindCanvas(canvas) {
    canvas.addEventListener('pointerdown', function (e) {
      canvas.setPointerCapture(e.pointerId);
      S.pointer.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (S.pointer.pts.size === 1) {
        S.pointer.active = true;
        S.pointer.moved = false;
        S.pointer.startX = e.clientX;
        S.pointer.startY = e.clientY;
        S.pointer.origCamX = S.cam.x;
        S.pointer.origCamZ = S.cam.z;
      } else if (S.pointer.pts.size === 2) {
        var arr = Array.from(S.pointer.pts.values());
        S.pointer.pinchDist = Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y);
        S.pointer.pinchCell = S.cam.cell;
        S.pointer.moved = true;
      }
    });

    canvas.addEventListener('pointermove', function (e) {
      var rect = canvas.getBoundingClientRect();
      var hover = screenToChunk(e.clientX - rect.left, e.clientY - rect.top, canvas);
      var hud = $('crMapHud');
      if (hud) {
        hud.textContent = 'Chunk ' + hover.x + ', ' + hover.z + ' (Block ' + (hover.x * 16) + ', ' + (hover.z * 16) + ')';
      }

      if (!S.pointer.pts.has(e.pointerId)) return;
      S.pointer.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (S.pointer.pts.size === 2) {
        var arr = Array.from(S.pointer.pts.values());
        var dist = Math.hypot(arr[0].x - arr[1].x, arr[0].y - arr[1].y);
        if (S.pointer.pinchDist > 5) {
          S.cam.cell = Math.max(2, Math.min(48, S.pointer.pinchCell * (dist / S.pointer.pinchDist)));
          drawMap();
        }
        return;
      }

      if (S.pointer.active) {
        var dx = e.clientX - S.pointer.startX;
        var dy = e.clientY - S.pointer.startY;
        if (Math.hypot(dx, dy) > 4) S.pointer.moved = true;
        S.cam.x = S.pointer.origCamX - dx / S.cam.cell;
        S.cam.z = S.pointer.origCamZ - dy / S.cam.cell;
        drawMap();
      }
    });

    function onEnd(e) {
      var wasMoved = S.pointer.moved;
      S.pointer.pts.delete(e.pointerId);
      if (S.pointer.pts.size === 0) {
        S.pointer.active = false;
        if (!wasMoved) {
          var rect = canvas.getBoundingClientRect();
          var pos = screenToChunk(e.clientX - rect.left, e.clientY - rect.top, canvas);
          S.selectedChunkId = S.activeDim + ':' + pos.x + ':' + pos.z;
          var protStat = $('crStatProtected');
        if (protStat) protStat.textContent = String(S.protectedIds.size);
        renderInspector();
          drawMap();
        }
      }
    }
    canvas.addEventListener('pointerup', onEnd);
    canvas.addEventListener('pointercancel', onEnd);

    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      S.cam.cell = Math.max(2, Math.min(48, S.cam.cell * factor));
      drawMap();
    }, { passive: false });

    canvas.addEventListener('keydown', function (e) {
      var step = Math.max(1, Math.round(60 / S.cam.cell));
      if (e.key === 'ArrowLeft') { e.preventDefault(); S.cam.x -= step; drawMap(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); S.cam.x += step; drawMap(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); S.cam.z -= step; drawMap(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); S.cam.z += step; drawMap(); }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); S.cam.cell = Math.min(48, S.cam.cell * 1.25); drawMap(); }
      else if (e.key === '-') { e.preventDefault(); S.cam.cell = Math.max(2, S.cam.cell / 1.25); drawMap(); }
      else if (e.key === '0') { e.preventDefault(); fitCamera(); drawMap(); }
    });
  }

  function renderInspector() {
    var box = $('crInspector');
    if (!box || !S.scan) return;
    clearNode(box);
    box.appendChild(el('h3', { text: 'Chunk Inspector' }));

    if (!S.selectedChunkId) {
      box.appendChild(el('p', { text: 'Tap or click any chunk on the map to inspect its status, reasons, and Protect toggle.' }));
      return;
    }

    var parts = S.selectedChunkId.split(':');
    var dim = Number(parts[0]);
    var cx = Number(parts[1]);
    var cz = Number(parts[2]);
    box.appendChild(el('div', { text: DIM_NAMES[dim] + ' chunk (' + cx + ', ' + cz + ')' }));
    box.appendChild(el('div', { style: 'color:#b9a58a', text: 'Blocks X ' + (cx * 16) + '..' + (cx * 16 + 15) + ', Z ' + (cz * 16) + '..' + (cz * 16 + 15) }));

    var c = S.chunkById.get(S.selectedChunkId);
    var hole = S.holeById.get(S.selectedChunkId);
    if (!c && hole) {
      box.appendChild(el('div', { style: 'color:#fbbf24;font-weight:700', text: 'Suspected hole (missing — NOT certain)' }));
      box.appendChild(el('p', { text: 'No database records exist for this chunk, yet ' + hole.neighborsCard + '/4 adjacent chunks are saved. Minecraft normally generates missing chunks when visited.' }));
      return;
    }
    if (!c) {
      box.appendChild(el('p', { text: 'Never generated (no data in database). Left untouched.' }));
      return;
    }

    var isProt = S.protectedIds.has(c.id);
    box.appendChild(el('div', {
      style: 'font-weight:700;color:' + (c.status === 'broken' ? '#f87171' : '#4ade80'),
      text: 'Status: ' + c.status.toUpperCase() + (isProt ? ' (PROTECTED)' : '')
    }));
    box.appendChild(el('div', { text: 'Records: ' + c.recordCount + ' · SubChunks: ' + c.subChunkCount + ' · Entities: ' + c.actorCount + ' · BlockEntities: ' + c.blockEntityCount }));
    box.appendChild(el('div', { text: 'Stored size: ' + fmtBytes(c.bytesTotal) }));
    box.appendChild(el('div', { text: 'Build guess (Mode 2): ' + (c.buildClass === 'built' ? 'Likely built' : c.buildClass === 'uncertain' ? 'Uncertain' : 'Likely explored only') }));

    if (c.reasons.length) {
      box.appendChild(el('div', { style: 'color:#fca5a5;font-weight:700', text: 'Corruption details:' }));
      box.appendChild(el('ul', null, c.reasons.map(function (r) { return el('li', { text: r }); })));
    }
    if (c.buildReasons.length) {
      box.appendChild(el('div', { style: 'color:#d6c8b4;font-weight:700', text: 'Detection clues (guess):' }));
      box.appendChild(el('ul', null, c.buildReasons.map(function (r) { return el('li', { text: r }); })));
    }
    if (c.unknownTags && c.unknownTags.length) {
      box.appendChild(el('div', { style: 'color:#fbbf24', text: 'Unknown tag bytes seen: ' + c.unknownTags.map(function (t) { return '0x' + t.toString(16); }).join(', ') }));
    }

    var toggleBtn = el('button', {
      type: 'button',
      class: 'btn ' + (isProt ? 'btn-ghost' : 'btn-primary'),
      text: isProt ? 'Unprotect this chunk' : 'Protect this chunk',
      onclick: function () {
        if (S.protectedIds.has(c.id)) S.protectedIds.delete(c.id);
        else S.protectedIds.add(c.id);
        S.confirmChecked = false;
        var protStat = $('crStatProtected');
        if (protStat) protStat.textContent = String(S.protectedIds.size);
        renderInspector();
        renderWarningsAndConfirm();
        drawMap();
      }
    });
    box.appendChild(toggleBtn);
  }

  /* --------------------------------------------------- Rendering */

  function renderSteps(root) {
    var activeIdx = S.phase === 'upload' ? 0 : S.phase === 'scanning' ? 1 : S.phase === 'review' ? 2 : S.phase === 'processing' ? 5 : S.phase === 'done' ? 6 : 0;
    var labels = ['Upload', 'Scan', 'Choose mode', 'Preview', 'Confirm', 'Process', 'Download'];
    var ol = el('ol', { class: 'cr-steps', 'aria-label': 'Repair steps' });
    labels.forEach(function (lbl, i) {
      var cls = 'cr-step' + (i === activeIdx ? ' is-active' : i < activeIdx ? ' is-done' : '');
      ol.appendChild(el('li', { class: cls, text: (i + 1) + '. ' + lbl, 'aria-current': i === activeIdx ? 'step' : null }));
    });
    root.appendChild(ol);
  }

  function renderUpload(root) {
    var fi = el('input', {
      type: 'file',
      id: 'crFileInput',
      accept: '.mcworld,.mctemplate,.zip',
      onchange: function () { if (fi.files && fi.files[0]) startScanFile(fi.files[0]); }
    });
    var drop = el('div', {
      class: 'mc-drop',
      id: 'crDrop',
      role: 'button',
      tabindex: '0',
      'aria-label': 'Drop a .mcworld file or press Enter to choose a file',
      onclick: function (e) { if (!e.target.closest('button')) fi.click(); },
      onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } }
    }, [
      el('div', { class: 'title', text: 'Drop your .mcworld here' }),
      el('div', { class: 'subtitle', text: 'Supports .mcworld, .mctemplate, and .zip Bedrock worlds (max 512 MB). Scan is 100% read-only.' }),
      fi,
      el('div', { class: 'mc-drop-actions' }, [
        el('button', { type: 'button', class: 'btn btn-primary', text: 'Choose .mcworld file', onclick: function () { fi.click(); } })
      ])
    ]);

    ['dragenter', 'dragover'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('dragover'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) {
        e.preventDefault();
        drop.classList.remove('dragover');
        if (ev === 'drop' && e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
          startScanFile(e.dataTransfer.files[0]);
        }
      });
    });

    root.appendChild(drop);
    root.appendChild(el('div', { class: 'cr-alert ok', style: 'margin-top:14px', text: 'Private by design: your world never leaves this device. Nothing is uploaded, tracked, or stored after you refresh.' }));
    root.appendChild(el('div', { class: 'cr-alert warn', text: 'Always keep a backup copy of your original world. Repair exports a new .mcworld file and never edits the file you selected.' }));
  }

  function updateProgressDOM() {
    var p = S.progress;
    var bar = $('crProgFill');
    var track = $('crProgTrack');
    var label = $('crProgMsg');
    var meta = $('crProgMeta');
    if (bar) bar.style.width = Math.round(p.pct) + '%';
    if (track) track.setAttribute('aria-valuenow', String(Math.round(p.pct)));
    if (label) label.textContent = (p.step ? p.step.toUpperCase() + ' — ' : '') + Math.round(p.pct) + '% · ' + (p.message || '');
    if (meta) {
      meta.textContent =
        'Done: ' + p.done + ' / ' + p.total + ' (remaining: ' + p.remaining + ')' +
        ' · Broken found: ' + p.brokenFound + ' · Broken reset: ' + p.brokenReset +
        ' · Elapsed: ' + fmtDuration(p.elapsedMs) +
        ' · ETA: ' + fmtDuration(p.etaMs) +
        (p.dimension ? ' · Dimension: ' + p.dimension : '');
    }
  }

  function renderProgress(root, titleText) {
    root.appendChild(el('h2', { style: 'margin:0 0 8px;color:#e8b32d;font-size:16px', text: titleText }));
    root.appendChild(el('div', { id: 'crProgMsg', style: 'font-size:13px;color:#f5ecd9' }));
    var track = el('div', { class: 'cr-progress-track', id: 'crProgTrack', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, [
      el('div', { class: 'cr-progress-fill', id: 'crProgFill' })
    ]);
    root.appendChild(track);
    root.appendChild(el('div', { id: 'crProgMeta', style: 'font-family:var(--font-mono,monospace);font-size:12px;color:#c8b89f' }));
    root.appendChild(el('div', { class: 'cr-actions' }, [
      el('button', { type: 'button', class: 'btn btn-ghost', text: 'Cancel', onclick: cancelActiveJob })
    ]));
    updateProgressDOM();
  }

  function renderWarningsAndConfirm() {
    var host = $('crConfirmHost');
    if (!host || !S.scan) return;
    clearNode(host);
    var preview = computePreviewStats();

    var warnBox = el('div', { class: 'cr-alert ' + (S.mode === 3 ? 'danger' : 'warn') });
    warnBox.appendChild(el('strong', { text: 'Read carefully before running Mode ' + S.mode + ':' }));
    var ul = el('ul', { style: 'margin:6px 0 0;padding-left:18px' });
    if (S.mode === 1) {
      ul.appendChild(el('li', { text: 'Removes all LevelDB records (terrain, block entities, digp, and unreferenced actorprefix entities) for ' + preview.affected + ' confirmed broken chunk(s).' }));
      if (S.includeSuspected) ul.appendChild(el('li', { text: preview.suspectedAffected + ' suspected missing hole(s) are opted-in; missing holes have no saved records to remove and Minecraft will regenerate them when visited.' }));
    } else if (S.mode === 2) {
      ul.appendChild(el('li', { text: 'Removes ' + preview.affected + ' chunk(s) guessed as "likely explored only" (plus broken chunks if checked).' }));
      ul.appendChild(el('li', { text: 'Detection is a GUESS: simple dirt, stone, or wood builds can look natural, and villages/structures can look built. Check the map and protect anything important.' }));
    } else {
      ul.appendChild(el('li', { text: 'Last resort: removes ' + preview.affected + ' chunk(s) OUTSIDE all Safe Zones in the selected dimensions.' }));
    }
    ul.appendChild(el('li', { text: 'What may be lost in reset chunks: builds, farms, chests/items, mobs, villagers, and pets.' }));
    ul.appendChild(el('li', { text: 'Terrain seams may appear where reset chunks regenerate in a newer Minecraft version.' }));
    ul.appendChild(el('li', { text: 'Resetting chunks may NOT fix corruption inside level.dat, player data, or damaged database manifest/table files.' }));
    warnBox.appendChild(ul);
    host.appendChild(warnBox);

    if (S.mode === 3 && preview.missingZoneDims.length) {
      host.appendChild(el('div', {
        class: 'cr-alert danger',
        text: 'Blocked: Safe Zones mode cannot run with zero zones in selected dimension(s): ' + preview.missingZoneDims.join(', ') + '. Add at least one zone or uncheck that dimension.'
      }));
    }
    preview.outsideWarnings.forEach(function (w) {
      host.appendChild(el('div', { class: 'cr-alert danger', text: 'Warning: ' + w }));
    });

    if (preview.skippedProtected > 0) {
      host.appendChild(el('div', { class: 'cr-alert ok', text: preview.skippedProtected + ' chunk(s) are protected and will NOT be reset.' }));
    }

    var chk = el('input', {
      type: 'checkbox',
      id: 'crConfirmChk',
      checked: S.confirmChecked,
      onchange: function () {
        S.confirmChecked = chk.checked;
        updateProcessBtn();
      }
    });
    host.appendChild(el('label', { class: 'cr-check-row', for: 'crConfirmChk' }, [
      chk,
      el('span', { text: 'I have a backup of the original world and understand ' + preview.affected + ' chunk(s) will be permanently removed from the exported copy.' })
    ]));

    if (S.mode === 3) {
      var ti = el('input', {
        type: 'text',
        id: 'crResetInput',
        value: S.confirmResetText,
        placeholder: 'Type RESET to confirm',
        'aria-label': 'Type RESET to confirm Safe Zones reset',
        style: 'width:220px;padding:8px 10px;background:#1b110e;color:#f5ecd9;border:1px solid #ef4444;border-radius:4px;font-family:var(--font-mono,monospace)',
        oninput: function () {
          S.confirmResetText = ti.value;
          updateProcessBtn();
        }
      });
      host.appendChild(el('div', { style: 'margin:8px 0' }, [
        el('label', { for: 'crResetInput', style: 'display:block;font-size:12px;color:#fca5a5;margin-bottom:4px', text: 'Type RESET (all caps) to enable Safe Zones export:' }),
        ti
      ]));
    }

    var runBtn = el('button', {
      type: 'button',
      id: 'crProcessBtn',
      class: 'btn btn-primary',
      text: 'Process & export repaired .mcworld (' + preview.affected + ' chunks)',
      onclick: startProcess
    });
    host.appendChild(el('div', { class: 'cr-actions' }, [
      runBtn,
      el('button', { type: 'button', class: 'btn btn-ghost', text: 'Choose another world', onclick: resetAll })
    ]));
    updateProcessBtn();
  }

  function updateProcessBtn() {
    var btn = $('crProcessBtn');
    if (!btn) return;
    var preview = computePreviewStats();
    var ok = S.confirmChecked &&
      !(S.mode === 3 && preview.missingZoneDims.length > 0) &&
      !(S.mode === 3 && S.confirmResetText.trim() !== 'RESET');
    btn.disabled = !ok;
  }

  function renderZonesUI() {
    var host = $('crZonesHost');
    if (!host) return;
    clearNode(host);
    if (S.mode !== 3) return;

    var wrap = el('div', { class: 'cr-alert', style: 'margin-bottom:14px' });
    wrap.appendChild(el('strong', { text: 'Safe Zones — ' + DIM_NAMES[S.activeDim] }));
    wrap.appendChild(el('p', { style: 'margin:4px 0 10px;font-size:12px;color:#c8b89f', text: 'Add one or more zones using two X/Z block corners. Everything OUTSIDE all zones in selected dimensions will be reset.' }));

    var x1 = el('input', { type: 'number', placeholder: '-128', 'aria-label': 'Corner 1 X block' });
    var z1 = el('input', { type: 'number', placeholder: '-128', 'aria-label': 'Corner 1 Z block' });
    var x2 = el('input', { type: 'number', placeholder: '128', 'aria-label': 'Corner 2 X block' });
    var z2 = el('input', { type: 'number', placeholder: '128', 'aria-label': 'Corner 2 Z block' });
    var mInput = el('input', {
      type: 'number',
      min: '0',
      max: '64',
      value: String(S.marginChunks),
      'aria-label': 'Extra margin in chunks',
      oninput: function () {
        S.marginChunks = Math.max(0, Math.min(64, Math.floor(Number(mInput.value) || 0)));
        renderWarningsAndConfirm();
        drawMap();
      }
    });

    function styleNum(inp) {
      inp.style.cssText = 'width:100%;padding:7px 8px;background:#120c0a;color:#f5ecd9;border:1px solid #4a3a2c;border-radius:4px;font-family:var(--font-mono,monospace);font-size:12px';
      return inp;
    }

    var addBtn = el('button', {
      type: 'button',
      class: 'btn btn-primary',
      text: 'Add zone',
      onclick: function () {
        var vals = [x1.value, z1.value, x2.value, z2.value].map(Number);
        if (vals.some(function (v, idx) { return [x1, z1, x2, z2][idx].value.trim() === '' || !isFinite(v); })) return;
        S.zonesByDim[S.activeDim].push({ x1: vals[0], z1: vals[1], x2: vals[2], z2: vals[3] });
        x1.value = ''; z1.value = ''; x2.value = ''; z2.value = '';
        S.confirmChecked = false;
        renderZonesUI();
        renderWarningsAndConfirm();
        drawMap();
      }
    });

    wrap.appendChild(el('div', { class: 'cr-zone-form' }, [
      el('label', null, [el('div', { style: 'font-size:10px;color:#b9a58a', text: 'Corner 1 X' }), styleNum(x1)]),
      el('label', null, [el('div', { style: 'font-size:10px;color:#b9a58a', text: 'Corner 1 Z' }), styleNum(z1)]),
      el('label', null, [el('div', { style: 'font-size:10px;color:#b9a58a', text: 'Corner 2 X' }), styleNum(x2)]),
      el('label', null, [el('div', { style: 'font-size:10px;color:#b9a58a', text: 'Corner 2 Z' }), styleNum(z2)]),
      el('label', null, [el('div', { style: 'font-size:10px;color:#b9a58a', text: 'Margin (chunks)' }), styleNum(mInput)]),
      addBtn
    ]));

    var listEl = el('div', { class: 'cr-zone-list' });
    var zones = S.zonesByDim[S.activeDim];
    if (!zones.length) {
      listEl.appendChild(el('div', { style: 'font-size:12px;color:#fca5a5', text: 'No Safe Zones added for ' + DIM_NAMES[S.activeDim] + ' yet.' }));
    } else {
      zones.forEach(function (z, idx) {
        var nz = safeZoneNormalized(z, S.marginChunks);
        listEl.appendChild(el('div', { class: 'cr-zone-row' }, [
          el('span', { text: 'Zone #' + (idx + 1) + ': blocks (' + z.x1 + ', ' + z.z1 + ') to (' + z.x2 + ', ' + z.z2 + ') -> chunks X ' + nz.minCX + '..' + nz.maxCX + ', Z ' + nz.minCZ + '..' + nz.maxCZ }),
          el('button', {
            type: 'button',
            class: 'btn btn-ghost',
            style: 'min-height:30px;padding:4px 10px;font-size:11px',
            text: 'Remove',
            onclick: function () {
              zones.splice(idx, 1);
              S.confirmChecked = false;
              renderZonesUI();
              renderWarningsAndConfirm();
              drawMap();
            }
          })
        ]));
      });
    }
    wrap.appendChild(listEl);
    host.appendChild(wrap);
  }

  function renderReview(root) {
    var sc = S.scan;
    var totalBroken = sc.dimSummaries[0].broken + sc.dimSummaries[1].broken + sc.dimSummaries[2].broken;
    var totalHoles = sc.dimSummaries[0].suspectedHoles + sc.dimSummaries[1].suspectedHoles + sc.dimSummaries[2].suspectedHoles;

    // Header summary (strictly textContent for world name / file name!)
    root.appendChild(el('div', { class: 'cr-alert', style: 'display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px' }, [
      el('div', null, [
        el('strong', { text: (sc.worldName || 'Unnamed World') }),
        el('span', { style: 'color:#b9a58a', text: ' — ' + sc.fileName + ' (' + fmtBytes(sc.zipBytes) + ', ' + (sc.gameVersion ? 'v' + sc.gameVersion : 'version unknown') + ', manifest: ' + sc.manifestName + ')' })
      ]),
      el('button', { type: 'button', class: 'btn btn-ghost', style: 'min-height:30px;padding:4px 10px;font-size:11px', text: 'Open another world', onclick: resetAll })
    ]));

    if (sc.sizeWarning) root.appendChild(el('div', { class: 'cr-alert warn', text: sc.sizeWarning }));
    if (sc.levelError) root.appendChild(el('div', { class: 'cr-alert warn', text: 'level.dat warning: ' + sc.levelError }));

    if (sc.fatalStructure || sc.dbIssues.length) {
      var dbBox = el('div', { class: 'cr-alert danger' });
      dbBox.appendChild(el('strong', { text: (sc.fatalStructure ? 'Database structure damage detected!' : 'Database warnings detected:') + ' (' + sc.dbIssues.length + ')' }));
      dbBox.appendChild(el('p', { style: 'margin:4px 0 8px', text: 'Issues inside MANIFEST, CURRENT, .ldb tables, or .log files are reported separately and cannot always be fixed by resetting chunks alone.' }));
      var list = el('div', { class: 'cr-details-list' });
      sc.dbIssues.slice(0, 50).forEach(function (iss) {
        list.appendChild(el('div', { text: '[' + iss.severity + '] ' + iss.file + (iss.offset !== undefined ? ' @' + iss.offset : '') + ': ' + iss.message }));
      });
      dbBox.appendChild(list);
      root.appendChild(dbBox);
    }

    if (sc.sharedActorCount || sc.danglingActorRefs || sc.unknownChunkTagCount) {
      root.appendChild(el('div', {
        class: 'cr-alert warn',
        text: 'Scan notes: ' + sc.globalKeyCount + ' global keys protected' +
          (sc.sharedActorCount ? ' · ' + sc.sharedActorCount + ' shared entity UID(s) (kept while any surviving chunk references them)' : '') +
          (sc.danglingActorRefs ? ' · ' + sc.danglingActorRefs + ' dangling digp entity link(s)' : '') +
          (sc.unknownChunkTagCount ? ' · ' + sc.unknownChunkTagCount + ' unknown chunk tag key(s) left untouched' : '')
      }));
    }

    var stats = el('div', { class: 'cr-stats-grid' });
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Saved chunks' }), el('div', { class: 'cr-stat-val', text: String(sc.chunks.length) })]));
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Confirmed broken' }), el('div', { class: 'cr-stat-val ' + (totalBroken ? 'bad' : 'good'), text: String(totalBroken) })]));
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Suspected holes' }), el('div', { class: 'cr-stat-val ' + (totalHoles ? 'warn' : ''), text: String(totalHoles) })]));
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Protected' }), el('div', { class: 'cr-stat-val', id: 'crStatProtected', text: String(S.protectedIds.size) })]));
    root.appendChild(stats);

    // Map toolbar
    var toolbar = el('div', { class: 'cr-map-toolbar' });
    var dimTabs = el('div', { class: 'cr-dim-tabs', role: 'tablist', 'aria-label': 'Dimensions' });
    [0, 1, 2].forEach(function (d) {
      var ds = sc.dimSummaries[d];
      dimTabs.appendChild(el('button', {
        type: 'button',
        role: 'tab',
        'aria-selected': S.activeDim === d ? 'true' : 'false',
        class: 'cr-dim-btn' + (S.activeDim === d ? ' is-active' : ''),
        text: ds.name + ' (' + ds.total + ')',
        onclick: function () {
          S.activeDim = d;
          S.selectedChunkId = null;
          fitCamera();
          render();
        }
      }));
    });
    toolbar.appendChild(dimTabs);
    toolbar.appendChild(el('div', { class: 'cr-zoom-controls' }, [
      el('button', { type: 'button', class: 'cr-icon-btn', 'aria-label': 'Zoom in', text: '+', onclick: function () { S.cam.cell = Math.min(48, S.cam.cell * 1.25); drawMap(); } }),
      el('button', { type: 'button', class: 'cr-icon-btn', 'aria-label': 'Zoom out', text: '−', onclick: function () { S.cam.cell = Math.max(2, S.cam.cell / 1.25); drawMap(); } }),
      el('button', { type: 'button', class: 'cr-icon-btn', 'aria-label': 'Fit map to saved chunks', text: 'Fit', onclick: function () { fitCamera(); drawMap(); } })
    ]));
    root.appendChild(toolbar);

    // Map + Inspector
    var canvas = el('canvas', {
      id: 'crCanvas',
      class: 'cr-canvas',
      tabindex: '0',
      role: 'img',
      'aria-label': 'Zoomable chunk map for ' + DIM_NAMES[S.activeDim] + '. Use arrow keys to pan, plus and minus to zoom, 0 to fit.'
    });
    bindCanvas(canvas);

    var mapLayout = el('div', { class: 'cr-map-layout' }, [
      el('div', null, [
        el('div', { class: 'cr-canvas-wrap' }, [
          canvas,
          el('div', { class: 'cr-map-hud', id: 'crMapHud', text: 'Hover/tap map for chunk coordinates' })
        ]),
        el('div', { class: 'cr-legend', 'aria-label': 'Map legend' }, [
          el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:#2e7d32' }), 'Healthy']),
          el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:#dc2626' }), 'Broken (/)']),
          el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:transparent;border:1.5px dashed #f59e0b' }), 'Suspected hole (uncertain)']),
          el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:#be123c' }), 'Selected for reset (X)']),
          el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:#0b0806;border:2px solid #38bdf8' }), 'Protected']),
          S.mode === 2 ? el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:#2563eb' }), 'Likely built']) : null,
          S.mode === 2 ? el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:#ca8a04' }), 'Uncertain']) : null,
          S.mode === 3 ? el('span', { class: 'cr-legend-item' }, [el('span', { class: 'cr-swatch', style: 'background:rgba(232,179,45,0.2);border:1.5px solid #e8b32d' }), 'Safe Zone']) : null
        ])
      ]),
      el('div', { class: 'cr-inspector', id: 'crInspector' })
    ]);
    root.appendChild(mapLayout);

    // Dimension selection checkboxes
    var dimRow = el('div', { style: 'display:flex;flex-wrap:wrap;gap:14px;margin:16px 0 10px;font-size:13px' }, [
      el('strong', { text: 'Apply to dimensions:' })
    ]);
    [0, 1, 2].forEach(function (d) {
      var cb = el('input', {
        type: 'checkbox',
        checked: S.selectedDims[d],
        onchange: function () {
          S.selectedDims[d] = cb.checked;
          S.confirmChecked = false;
          renderWarningsAndConfirm();
          drawMap();
        }
      });
      dimRow.appendChild(el('label', { style: 'display:inline-flex;align-items:center;gap:6px;cursor:pointer' }, [cb, DIM_NAMES[d]]));
    });
    root.appendChild(dimRow);

    // Modes in exact required order: 1, 2, 3
    var modes = el('div', { class: 'cr-modes', role: 'radiogroup', 'aria-label': 'Repair mode' });
    [
      { id: 1, badge: 'Default · Safest', bCls: 'safe', title: '1. Repair broken chunks', desc: 'Resets only confirmed broken chunks (bad subchunks, corrupt NBT/digp/entity records). Suspected holes are opt-in.' },
      { id: 2, badge: 'Off by default', bCls: 'caution', title: '2. Reset explored-only chunks', desc: 'For when Mode 1 did not fix the world. Selects only chunks guessed as "likely explored only". Villages can look built; simple bases can look natural.' },
      { id: 3, badge: 'Last resort', bCls: 'danger', title: '3. Safe Zones', desc: 'Keep only areas inside your X/Z block corners (with optional chunk margin). Everything outside all zones is reset.' }
    ].forEach(function (m) {
      var card = el('button', {
        type: 'button',
        role: 'radio',
        'aria-checked': S.mode === m.id ? 'true' : 'false',
        class: 'cr-mode-card' + (S.mode === m.id ? ' is-selected' : '') + (m.id === 3 ? ' is-danger' : ''),
        onclick: function () {
          S.mode = m.id;
          S.confirmChecked = false;
          S.confirmResetText = '';
          render();
        }
      }, [
        el('span', { class: 'cr-mode-badge ' + m.bCls, text: m.badge }),
        el('span', { class: 'cr-mode-title', text: m.title }),
        el('span', { class: 'cr-mode-desc', text: m.desc })
      ]);
      modes.appendChild(card);
    });
    root.appendChild(modes);

    // Mode-specific options
    if (S.mode === 1) {
      var opt1 = el('input', {
        type: 'checkbox',
        id: 'crOptSuspected',
        checked: S.includeSuspected,
        onchange: function () {
          S.includeSuspected = opt1.checked;
          renderWarningsAndConfirm();
        }
      });
      root.appendChild(el('label', { class: 'cr-check-row', for: 'crOptSuspected' }, [
        opt1,
        el('span', { text: 'Opt-in: include suspected holes in summary report (' + totalHoles + ' missing surrounded chunks — uncertain, not guaranteed corrupt).' })
      ]));
    } else if (S.mode === 2) {
      var opt2 = el('input', {
        type: 'checkbox',
        id: 'crOptBroken2',
        checked: S.includeBrokenInMode2,
        onchange: function () {
          S.includeBrokenInMode2 = opt2.checked;
          renderWarningsAndConfirm();
          drawMap();
        }
      });
      root.appendChild(el('label', { class: 'cr-check-row', for: 'crOptBroken2' }, [
        opt2,
        el('span', { text: 'Also reset confirmed broken chunks (' + totalBroken + ').' })
      ]));
    }

    root.appendChild(el('div', { id: 'crZonesHost' }));
    root.appendChild(el('div', { id: 'crConfirmHost' }));

    renderZonesUI();
    renderInspector();
    renderWarningsAndConfirm();
    requestAnimationFrame(drawMap);
  }

  function renderDone(root) {
    var out = S.output;
    var rs = out.summary;
    root.appendChild(el('div', { class: 'cr-alert ok' }, [
      el('strong', { text: 'Export verified and ready to download!' }),
      el('p', { style: 'margin:4px 0 0', text: 'The new archive was re-opened from scratch: all ' + rs.keptKeyCount + ' surviving keys matched byte-for-byte and all ' + rs.deletedKeyCount + ' removed keys are gone.' })
    ]));

    var stats = el('div', { class: 'cr-stats-grid' });
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Chunks reset' }), el('div', { class: 'cr-stat-val', text: String(rs.chunksReset) })]));
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Broken reset' }), el('div', { class: 'cr-stat-val', text: String(rs.brokenReset) })]));
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Entities removed' }), el('div', { class: 'cr-stat-val', text: String(rs.deletedActors) })]));
    stats.appendChild(el('div', { class: 'cr-stat' }, [el('div', { class: 'cr-stat-label', text: 'Output size' }), el('div', { class: 'cr-stat-val', text: fmtBytes(out.outputBytes) })]));
    root.appendChild(stats);

    root.appendChild(el('p', { style: 'font-size:13px;color:#d6c8b4', text: 'Removed: ' + rs.deletedChunkRecords + ' chunk records, ' + rs.deletedDigp + ' digp entries, ' + rs.deletedActors + ' actorprefix entities (' + rs.preservedSharedActors + ' shared kept). Preserved: ' + rs.preservedGlobal + ' global keys and level.dat byte-for-byte. Elapsed: ' + fmtDuration(out.elapsedMs) + '.' }));

    var dl = el('a', {
      class: 'btn btn-primary',
      href: S.activeBlobUrl,
      download: out.fileName,
      text: 'Download ' + out.fileName
    });
    var jsonBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost',
      text: 'Download report (.json)',
      onclick: function () {
        var obj = buildReportObject();
        downloadText(JSON.stringify(obj, null, 2), out.fileName.replace(/\.mcworld$/i, '') + '-report.json', 'application/json');
      }
    });
    var txtBtn = el('button', {
      type: 'button',
      class: 'btn btn-ghost',
      text: 'Download report (.txt)',
      onclick: function () {
        var obj = buildReportObject();
        downloadText(formatTextReport(obj), out.fileName.replace(/\.mcworld$/i, '') + '-report.txt', 'text/plain');
      }
    });
    root.appendChild(el('div', { class: 'cr-actions' }, [
      dl, jsonBtn, txtBtn,
      el('button', { type: 'button', class: 'btn btn-ghost', text: 'Repair another world', onclick: resetAll })
    ]));
  }

  function renderError(root) {
    root.appendChild(el('div', { class: 'cr-alert danger' }, [
      el('strong', { text: 'Could not complete operation' }),
      el('p', { style: 'margin:6px 0 0', text: S.errorMessage })
    ]));
    root.appendChild(el('div', { class: 'cr-actions' }, [
      el('button', { type: 'button', class: 'btn btn-primary', text: 'Start over', onclick: resetAll })
    ]));
  }

  function render() {
    var root = $('crApp');
    if (!root) return;
    clearNode(root);
    renderSteps(root);
    if (S.phase === 'upload') renderUpload(root);
    else if (S.phase === 'scanning') renderProgress(root, 'Scanning world (read-only)…');
    else if (S.phase === 'review') renderReview(root);
    else if (S.phase === 'processing') renderProgress(root, 'Repairing and verifying world…');
    else if (S.phase === 'done') renderDone(root);
    else renderError(root);
  }

  window.addEventListener('resize', function () {
    if (S.phase === 'review') drawMap();
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render);
  else render();
})();
