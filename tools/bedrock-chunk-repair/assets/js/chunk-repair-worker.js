/*
 * chunk-repair-worker.js — Same-origin Web Worker for Bedrock Chunk Repair.
 * Uses importScripts with self-hosted libraries only (no CDN, no blob workers, no uploads).
 * Also exportable under Node.js for automated testing of the exact worker logic.
 */
(function (global) {
  'use strict';

  var MAX_ZIP_BYTES = 512 * 1024 * 1024;      // 512 MiB hard upload cap
  var WARN_ZIP_BYTES = 256 * 1024 * 1024;     // 256 MiB memory warning threshold
  var MAX_ENTRIES = 20000;                    // max files in archive
  var MAX_EXPANDED_BYTES = 512 * 1024 * 1024; // 512 MiB max expanded total
  var MAX_SINGLE_ENTRY = 256 * 1024 * 1024;   // 256 MiB max single entry
  var MAX_COMPRESSION_RATIO = 1000;           // reject extreme zip bombs (>1000x when >1 MiB)

  var fflate, NBT, LDB, CK;
  var isWorker = (typeof importScripts === 'function' && typeof window === 'undefined' && typeof module === 'undefined');

  if (isWorker) {
    importScripts(
      '../../../bedrock-world-editor/assets/js/vendor/fflate.min.js',
      '../../../bedrock-world-editor/assets/js/nbt.js',
      './leveldb-mcpe.js',
      './chunk-keys.js'
    );
    fflate = global.fflate;
    NBT = global.NBT;
    LDB = global.LevelDBMcpe;
    CK = global.ChunkKeys;
  }

  function initLibs(libs) {
    fflate = libs.fflate;
    NBT = libs.NBT;
    LDB = libs.LDB;
    CK = libs.CK;
  }

  /* --------------------------------------------------- Archive safety */

  function validateArchivePath(rawPath) {
    var s = String(rawPath || '');
    if (!s || s.indexOf('\u0000') !== -1) {
      throw new Error('Archive contains an invalid or NUL filename.');
    }
    var norm = s.replace(/\\/g, '/');
    if (norm.charAt(0) === '/' || /^[a-zA-Z]:/.test(norm)) {
      throw new Error('Archive contains an absolute path entry.');
    }
    var parts = norm.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        throw new Error('Archive contains a path traversal entry (..).');
      }
      out.push(seg.replace(/[\u0000-\u001f]/g, ''));
    }
    return out.join('/');
  }

  function unzipChecked(zipBytes) {
    if (!zipBytes || zipBytes.length === 0) {
      throw new Error('Uploaded file is empty.');
    }
    if (zipBytes.length > MAX_ZIP_BYTES) {
      throw new Error('Archive exceeds the 512 MB safety limit.');
    }

    var seenEntries = 0;
    var seenExpanded = 0;
    var limitErr = null;
    var unzipped = fflate.unzipSync(zipBytes, {
      filter: function (file) {
        if (limitErr) return false;
        // Skip directory markers
        if (/\/$/.test(file.name)) return false;
        seenEntries += 1;
        if (seenEntries > MAX_ENTRIES) {
          limitErr = new Error('Archive has too many files (limit: ' + MAX_ENTRIES + ').');
          return false;
        }
        try {
          validateArchivePath(file.name);
        } catch (err) {
          limitErr = err;
          return false;
        }
        var orig = Number(file.originalSize) || 0;
        var comp = Number(file.size) || 0;
        if (orig < 0 || orig > MAX_SINGLE_ENTRY) {
          limitErr = new Error('An archive entry exceeds the 256 MB single-file limit.');
          return false;
        }
        if (orig > 1024 * 1024 && comp > 0 && (orig / comp) > MAX_COMPRESSION_RATIO) {
          limitErr = new Error('Archive entry has a suspicious compression ratio (possible zip bomb).');
          return false;
        }
        seenExpanded += orig;
        if (seenExpanded > MAX_EXPANDED_BYTES) {
          limitErr = new Error('Archive expands beyond the 512 MB safety limit.');
          return false;
        }
        return true;
      }
    });
    if (limitErr) throw limitErr;

    var rawNames = Object.keys(unzipped);
    if (!rawNames.length) throw new Error('Archive contains no files.');

    // Secondary post-inflate verification (guards against lying zip headers).
    var actualExpanded = 0;
    var cleanPaths = rawNames.map(function (n) {
      actualExpanded += unzipped[n].length;
      if (actualExpanded > MAX_EXPANDED_BYTES) {
        throw new Error('Decompressed archive exceeds the 512 MB safety limit.');
      }
      return { raw: n, safe: validateArchivePath(n) };
    });

    // Strip single outer wrapper folder if every file shares it (common in manual zips).
    var wrapper = '';
    if (cleanPaths.every(function (p) { return p.safe.indexOf('/') > 0; })) {
      var firstDir = cleanPaths[0].safe.split('/')[0] + '/';
      if (cleanPaths.every(function (p) { return p.safe.indexOf(firstDir) === 0; })) {
        wrapper = firstDir;
      }
    }

    var allFiles = new Map();
    var dbFiles = new Map();
    for (var i = 0; i < cleanPaths.length; i++) {
      var cp = cleanPaths[i];
      var rel = wrapper ? cp.safe.slice(wrapper.length) : cp.safe;
      if (!rel) continue;
      if (allFiles.has(rel)) {
        throw new Error('Archive contains duplicate normalized file paths.');
      }
      var data = unzipped[cp.raw];
      allFiles.set(rel, data);
      if (rel.indexOf('db/') === 0 && rel.slice(3).indexOf('/') === -1) {
        dbFiles.set(rel.slice(3), data);
      }
    }

    return {
      allFiles: allFiles,
      dbFiles: dbFiles,
      wrapperPrefix: wrapper,
      expandedBytes: actualExpanded,
      entryCount: allFiles.size
    };
  }

  function decodeLevelMeta(allFiles) {
    var meta = { worldName: null, spawn: null, player: null, gameVersion: null, levelError: null };
    var lvlBytes = allFiles.get('level.dat');
    if (!lvlBytes) {
      meta.levelError = 'level.dat is missing from the archive.';
      return meta;
    }
    try {
      var body = lvlBytes;
      if (lvlBytes.length > 10 && lvlBytes[0] === 0x1f && lvlBytes[1] === 0x8b) {
        body = fflate.gunzipSync(lvlBytes);
      } else if (lvlBytes.length > 10 && lvlBytes[8] === 0x1f && lvlBytes[9] === 0x8b) {
        body = fflate.gunzipSync(lvlBytes.subarray(8));
      } else if (lvlBytes.length > 10 && (lvlBytes[8] & 0x0f) === 8 && (((lvlBytes[8] << 8) | lvlBytes[9]) % 31) === 0) {
        body = fflate.unzlibSync(lvlBytes.subarray(8));
      } else if (lvlBytes.length > 8) {
        body = lvlBytes.subarray(8);
      }
      var parsed = NBT.parseAuto(body, 0, 'little');
      var root = parsed.root;
      var nameTag = NBT.findChild(root, 'LevelName');
      if (nameTag && typeof nameTag.value === 'string') meta.worldName = nameTag.value;
      var sx = NBT.findChild(root, 'SpawnX');
      var sy = NBT.findChild(root, 'SpawnY');
      var sz = NBT.findChild(root, 'SpawnZ');
      if (sx && sy && sz) {
        meta.spawn = { x: Number(sx.value), y: Number(sy.value), z: Number(sz.value), dim: 0 };
      }
      var ver = NBT.findChild(root, 'lastOpenedWithVersion');
      if (ver && ver.value && ver.value.items) {
        meta.gameVersion = ver.value.items.map(function (it) { return Number(it.value); }).join('.');
      }
      var player = NBT.findChild(root, 'Player');
      if (player) {
        var pos = NBT.findChild(player, 'Pos');
        var dim = NBT.findChild(player, 'DimensionId');
        if (pos && pos.value && pos.value.items && pos.value.items.length === 3) {
          meta.player = {
            x: Number(pos.value.items[0].value),
            y: Number(pos.value.items[1].value),
            z: Number(pos.value.items[2].value),
            dim: dim ? Number(dim.value) : 0,
            source: 'level.dat:Player'
          };
        }
      }
    } catch (err) {
      meta.levelError = 'Could not decode level.dat metadata: ' + err.message;
    }
    return meta;
  }

  /* --------------------------------------------------- Repair plan logic */

  function computeResetSelection(scanResult, config) {
    var mode = config.mode; // 1 | 2 | 3
    var dims = new Set(config.dimensions || [0, 1, 2]);
    var protectedIds = new Set(config.protectedIds || []);
    var includeSuspected = !!config.includeSuspected;
    var zonesByDim = config.zonesByDim || {};
    var marginChunks = Math.max(0, Math.floor(Number(config.marginChunks) || 0));

    if (mode === 3) {
      dims.forEach(function (d) {
        var zList = zonesByDim[d] || zonesByDim[String(d)] || [];
        if (!zList.length) {
          throw new Error('Safe Zones mode requires at least one zone in every selected dimension (' + (CK.DIM_NAMES[d] || ('dim ' + d)) + ' has zero zones).');
        }
      });
    }

    var resetIds = new Set();
    var skippedProtected = 0;
    var suspectedSelected = 0;

    scanResult.chunks.forEach(function (c, id) {
      if (!dims.has(c.dim)) return;
      var want = false;
      if (mode === 1) {
        want = (c.status === 'broken');
      } else if (mode === 2) {
        want = (c.status === 'broken' && !!config.includeBrokenInMode2) || (c.buildClass === 'explored');
      } else if (mode === 3) {
        var zList = zonesByDim[c.dim] || zonesByDim[String(c.dim)] || [];
        want = !CK.isChunkInAnyZone(c.x, c.z, zList, marginChunks);
      }
      if (want) {
        if (protectedIds.has(id)) skippedProtected += 1;
        else resetIds.add(id);
      }
    });

    if (mode === 1 && includeSuspected) {
      scanResult.suspectedHoles.forEach(function (h) {
        if (dims.has(h.dim) && !protectedIds.has(h.id)) {
          suspectedSelected += 1; // Note: missing holes have no DB records to delete
        }
      });
    }

    return {
      resetIds: resetIds,
      skippedProtected: skippedProtected,
      suspectedSelected: suspectedSelected
    };
  }

  /* ---------------------------------------------- Worker session state */

  var session = null; // { zipName, zipBytesLen, archive, dbOpen, scan, levelMeta }
  var cancelled = false;

  function emitProgress(opts) {
    if (!isWorker) return;
    self.postMessage({
      type: 'progress',
      step: opts.step,
      pct: Math.max(0, Math.min(100, opts.pct)),
      done: opts.done || 0,
      total: opts.total || 0,
      remaining: Math.max(0, (opts.total || 0) - (opts.done || 0)),
      brokenFound: opts.brokenFound || 0,
      brokenReset: opts.brokenReset || 0,
      elapsedMs: opts.elapsedMs || 0,
      etaMs: opts.etaMs === undefined ? null : opts.etaMs,
      dimension: opts.dimension || '',
      message: opts.message || ''
    });
  }

  function estimateEta(elapsedMs, done, total) {
    if (done <= 0 || total <= done || elapsedMs < 150) return null;
    var rate = done / elapsedMs;
    return Math.round((total - done) / rate);
  }

  function serializeScanForUI(scan, dbOpen, levelMeta, zipInfo) {
    var chunkList = [];
    var dimCounts = { 0: 0, 1: 0, 2: 0 };
    scan.chunks.forEach(function (c) {
      dimCounts[c.dim] = (dimCounts[c.dim] || 0) + 1;
      chunkList.push({
        id: c.id,
        dim: c.dim,
        x: c.x,
        z: c.z,
        status: c.status,
        reasons: c.reasons,
        buildClass: c.buildClass,
        buildReasons: c.buildReasons,
        recordCount: c.recordCount,
        subChunkCount: c.subChunkCount,
        actorCount: c.actorCount,
        blockEntityCount: c.blockEntityIds.length,
        bytesTotal: c.bytesTotal,
        unknownTags: c.unknownTags,
        uniqueBlocks: c.uniqueBlocks
      });
    });

    return {
      fileName: zipInfo.fileName,
      zipBytes: zipInfo.zipBytes,
      expandedBytes: zipInfo.expandedBytes,
      entryCount: zipInfo.entryCount,
      sizeWarning: zipInfo.zipBytes > WARN_ZIP_BYTES
        ? 'This archive is over 256 MB. Processing may use significant RAM on mobile or low-memory PCs.'
        : null,
      worldName: levelMeta.worldName,
      gameVersion: levelMeta.gameVersion,
      spawn: levelMeta.spawn,
      player: scan.playerInfo || levelMeta.player,
      levelError: levelMeta.levelError,
      manifestName: dbOpen.manifestName,
      dbIssues: dbOpen.dbIssues,
      fatalStructure: dbOpen.fatalStructure,
      orphanFiles: dbOpen.orphanFiles,
      dbStats: dbOpen.stats,
      dimSummaries: scan.dimSummaries,
      globalKeyCount: scan.globalKeyCount,
      unknownChunkTagCount: scan.unknownChunkTagCount,
      orphanUnknownKeyCount: scan.orphanUnknownKeyCount,
      sharedActorCount: scan.sharedActorCount,
      danglingActorRefs: scan.danglingActorRefs,
      chunks: chunkList,
      suspectedHoles: scan.suspectedHoles
    };
  }

  function handleScan(buffer, fileName) {
    cancelled = false;
    session = null;
    var t0 = Date.now();
    var zipBytes = new Uint8Array(buffer);

    emitProgress({ step: 'reading', pct: 5, elapsedMs: 0, message: 'Reading and validating archive…' });
    var archive = unzipChecked(zipBytes);
    if (cancelled) throw new Error('__CANCELLED__');

    if (!archive.dbFiles.size) {
      throw new Error('No db/ LevelDB folder found inside this .mcworld archive.');
    }

    emitProgress({ step: 'reading', pct: 18, elapsedMs: Date.now() - t0, message: 'Reading level.dat metadata…' });
    var levelMeta = decodeLevelMeta(archive.allFiles);

    var dbOpen = LDB.openDatabase(archive.dbFiles, {
      fflate: fflate,
      shouldCancel: function () { return cancelled; },
      onProgress: function (p) {
        var pct = 20 + Math.round((p.done / p.total) * 30);
        var el = Date.now() - t0;
        emitProgress({
          step: 'reading',
          pct: pct,
          done: p.done,
          total: p.total,
          elapsedMs: el,
          etaMs: estimateEta(el, pct - 5, 95),
          message: 'Reading ' + p.file + ' (' + p.done + '/' + p.total + ')…'
        });
      }
    });

    var brokenSoFar = 0;
    var scan = CK.scanDatabaseChunks(dbOpen.live, NBT, {
      shouldCancel: function () { return cancelled; },
      onProgress: function (p) {
        var pct = p.stage === 'keys'
          ? 50 + Math.round((p.done / p.total) * 35)
          : 85 + Math.round((p.done / p.total) * 14);
        var el = Date.now() - t0;
        emitProgress({
          step: 'scanning',
          pct: pct,
          done: p.done,
          total: p.total,
          brokenFound: brokenSoFar,
          elapsedMs: el,
          etaMs: estimateEta(el, pct - 5, 95),
          dimension: 'Overworld / Nether / End',
          message: p.stage === 'keys'
            ? 'Scanning records (' + p.done + '/' + p.total + ')…'
            : 'Classifying chunks (' + p.done + '/' + p.total + ')…'
        });
      }
    });

    var totalBroken = scan.dimSummaries[0].broken + scan.dimSummaries[1].broken + scan.dimSummaries[2].broken;
    session = {
      fileName: fileName,
      zipBytes: zipBytes.length,
      archive: archive,
      dbOpen: dbOpen,
      scan: scan,
      levelMeta: levelMeta
    };

    emitProgress({
      step: 'done',
      pct: 100,
      done: scan.chunks.size,
      total: scan.chunks.size,
      brokenFound: totalBroken,
      elapsedMs: Date.now() - t0,
      etaMs: 0,
      message: 'Scan complete.'
    });

    return serializeScanForUI(scan, dbOpen, levelMeta, {
      fileName: fileName,
      zipBytes: zipBytes.length,
      expandedBytes: archive.expandedBytes,
      entryCount: archive.entryCount
    });
  }

  function applyChunkReset(dbOpen, scan, config, hooks) {
    var shouldCancel = (hooks && hooks.shouldCancel) || function () { return false; };
    var onProgress = (hooks && hooks.onProgress) || function () {};
    var plan = computeResetSelection(scan, config);
    var resetIds = plan.resetIds;

    // Count actor UID references across reset vs surviving digp entries.
    var resetActorRefs = new Set();
    var survivingActorRefs = new Set();
    scan.digpRefsByChunk.forEach(function (refs, cid) {
      var target = resetIds.has(cid) ? resetActorRefs : survivingActorRefs;
      for (var i = 0; i < refs.length; i++) target.add(refs[i]);
    });

    var keptEntries = [];
    var deletedKeys = [];
    var deletedChunkRecords = 0;
    var deletedDigp = 0;
    var deletedActors = 0;
    var preservedSharedActors = 0;
    var preservedGlobal = 0;
    var brokenReset = 0;

    resetIds.forEach(function (cid) {
      var c = scan.chunks.get(cid);
      if (c && c.status === 'broken') brokenReset += 1;
    });

    var totalKeys = dbOpen.live.size;
    var doneKeys = 0;
    dbOpen.live.forEach(function (entry) {
      if (doneKeys % 500 === 0 && shouldCancel()) throw new Error('__CANCELLED__');
      doneKeys += 1;

      var info = CK.classifyKey(entry.key);
      var shouldDelete = false;
      if (info.kind === 'chunk') {
        if (resetIds.has(CK.chunkId(info.dim, info.x, info.z))) {
          shouldDelete = true;
          deletedChunkRecords += 1;
        }
      } else if (info.kind === 'digp') {
        if (resetIds.has(CK.chunkId(info.dim, info.x, info.z))) {
          shouldDelete = true;
          deletedDigp += 1;
        }
      } else if (info.kind === 'actor') {
        if (resetActorRefs.has(info.uidHex)) {
          if (survivingActorRefs.has(info.uidHex)) {
            preservedSharedActors += 1;
          } else {
            shouldDelete = true;
            deletedActors += 1;
          }
        }
      } else if (info.kind === 'global') {
        preservedGlobal += 1;
      }

      if (shouldDelete) deletedKeys.push(entry.key);
      else keptEntries.push({ key: entry.key, value: entry.value });

      if (doneKeys % 250 === 0 || doneKeys === totalKeys) {
        onProgress({ done: doneKeys, total: Math.max(1, totalKeys), dim: info.dim !== undefined ? CK.DIM_NAMES[info.dim] : '' });
      }
    });

    var perDimReset = { 0: 0, 1: 0, 2: 0 };
    resetIds.forEach(function (cid) {
      var d = CK.parseChunkId(cid).dim;
      perDimReset[d] = (perDimReset[d] || 0) + 1;
    });

    return {
      keptEntries: keptEntries,
      deletedKeys: deletedKeys,
      summary: {
        chunksReset: resetIds.size,
        brokenReset: brokenReset,
        skippedProtected: plan.skippedProtected,
        suspectedSelected: plan.suspectedSelected,
        perDimReset: perDimReset,
        deletedChunkRecords: deletedChunkRecords,
        deletedDigp: deletedDigp,
        deletedActors: deletedActors,
        preservedSharedActors: preservedSharedActors,
        preservedGlobal: preservedGlobal,
        keptKeyCount: keptEntries.length,
        deletedKeyCount: deletedKeys.length
      }
    };
  }

  function handleProcess(config) {
    if (!session) throw new Error('No world is currently scanned.');
    cancelled = false;
    var t0 = Date.now();
    var totalBroken = session.scan.dimSummaries[0].broken + session.scan.dimSummaries[1].broken + session.scan.dimSummaries[2].broken;

    emitProgress({
      step: 'repairing',
      pct: 5,
      brokenFound: totalBroken,
      elapsedMs: 0,
      message: 'Selecting records to remove…'
    });

    var res = applyChunkReset(session.dbOpen, session.scan, config, {
      shouldCancel: function () { return cancelled; },
      onProgress: function (p) {
        var el = Date.now() - t0;
        var pct = 5 + Math.round((p.done / p.total) * 30);
        emitProgress({
          step: 'repairing',
          pct: pct,
          done: p.done,
          total: p.total,
          brokenFound: totalBroken,
          elapsedMs: el,
          etaMs: estimateEta(el, pct - 5, 95),
          dimension: p.dim || 'All dimensions',
          message: 'Filtering keys (' + p.done + '/' + p.total + ')…'
        });
      }
    });

    emitProgress({
      step: 'repairing',
      pct: 36,
      brokenFound: totalBroken,
      brokenReset: res.summary.brokenReset,
      elapsedMs: Date.now() - t0,
      message: 'Compacting LevelDB tables…'
    });

    var compacted = LDB.writeCompactedDatabase(res.keptEntries, {
      fflate: fflate,
      compType: session.dbOpen.stats.preferredCompression,
      shouldCancel: function () { return cancelled; },
      onProgress: function (p) {
        var el = Date.now() - t0;
        var pct = 36 + Math.round((p.done / p.total) * 34);
        emitProgress({
          step: 'repairing',
          pct: pct,
          done: p.done,
          total: p.total,
          brokenFound: totalBroken,
          brokenReset: res.summary.brokenReset,
          elapsedMs: el,
          etaMs: estimateEta(el, pct - 5, 95),
          message: 'Writing SSTable ' + p.tableNumber + '…'
        });
      }
    });

    if (cancelled) throw new Error('__CANCELLED__');

    emitProgress({
      step: 'packing',
      pct: 72,
      done: res.summary.chunksReset,
      total: session.scan.chunks.size,
      brokenFound: totalBroken,
      brokenReset: res.summary.brokenReset,
      elapsedMs: Date.now() - t0,
      message: 'Packing .mcworld archive (keeping level.dat and other files unchanged)…'
    });

    var zipObj = {};
    // Copy every non-db/ file byte-for-byte (never re-encode level.dat!).
    session.archive.allFiles.forEach(function (data, relPath) {
      if (relPath.indexOf('db/') === 0) return;
      zipObj[relPath] = data;
    });
    compacted.dbFiles.forEach(function (data, dbName) {
      zipObj['db/' + dbName] = data;
    });

    var outZip = fflate.zipSync(zipObj, { level: 6 });
    if (cancelled) throw new Error('__CANCELLED__');

    emitProgress({
      step: 'packing',
      pct: 86,
      done: res.summary.chunksReset,
      total: session.scan.chunks.size,
      brokenFound: totalBroken,
      brokenReset: res.summary.brokenReset,
      elapsedMs: Date.now() - t0,
      message: 'Re-opening and validating exported .mcworld…'
    });

    // Mandatory post-export round-trip validation before offering download.
    var reopenedArchive = unzipChecked(outZip);
    var verification = LDB.verifyRoundTrip(res.keptEntries, reopenedArchive.dbFiles, res.deletedKeys, fflate);
    if (!verification.ok) {
      throw new Error('Export validation failed — refusing to deliver an unverified file: ' + verification.errors.slice(0, 5).join('; '));
    }

    var totalElapsed = Date.now() - t0;
    emitProgress({
      step: 'done',
      pct: 100,
      done: res.summary.chunksReset,
      total: session.scan.chunks.size,
      brokenFound: totalBroken,
      brokenReset: res.summary.brokenReset,
      elapsedMs: totalElapsed,
      etaMs: 0,
      message: 'Verified and ready to download.'
    });

    var baseName = String(session.fileName || 'world.mcworld').replace(/\.(mcworld|mctemplate|zip)$/i, '');
    var outName = baseName.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/^\.+/, '').trim() || 'world';
    return {
      fileName: outName + '-repaired.mcworld',
      bytes: outZip,
      summary: res.summary,
      tableCount: compacted.tableCount,
      verification: verification,
      elapsedMs: totalElapsed,
      outputBytes: outZip.length
    };
  }

  if (isWorker) {
    self.onmessage = function (ev) {
      var msg = ev.data || {};
      if (msg.type === 'cancel') {
        cancelled = true;
        return;
      }
      if (msg.type === 'reset') {
        session = null;
        cancelled = false;
        self.postMessage({ type: 'reset-ok' });
        return;
      }
      if (msg.type === 'scan') {
        try {
          var scanResult = handleScan(msg.buffer, msg.fileName || 'world.mcworld');
          self.postMessage({ type: 'scan-ok', result: scanResult });
        } catch (err) {
          if (err && err.message === '__CANCELLED__') {
            self.postMessage({ type: 'cancelled', phase: 'scan' });
          } else {
            self.postMessage({ type: 'error', phase: 'scan', message: (err && err.message) || String(err) });
          }
        }
        return;
      }
      if (msg.type === 'process') {
        try {
          var procResult = handleProcess(msg.config || {});
          self.postMessage(
            {
              type: 'process-ok',
              fileName: procResult.fileName,
              buffer: procResult.bytes.buffer,
              summary: procResult.summary,
              tableCount: procResult.tableCount,
              verification: procResult.verification,
              elapsedMs: procResult.elapsedMs,
              outputBytes: procResult.outputBytes
            },
            [procResult.bytes.buffer]
          );
        } catch (err2) {
          if (err2 && err2.message === '__CANCELLED__') {
            self.postMessage({ type: 'cancelled', phase: 'process' });
          } else {
            self.postMessage({ type: 'error', phase: 'process', message: (err2 && err2.message) || String(err2) });
          }
        }
      }
    };
  }

  var api = {
    MAX_ZIP_BYTES: MAX_ZIP_BYTES,
    WARN_ZIP_BYTES: WARN_ZIP_BYTES,
    MAX_ENTRIES: MAX_ENTRIES,
    MAX_EXPANDED_BYTES: MAX_EXPANDED_BYTES,
    initLibs: initLibs,
    validateArchivePath: validateArchivePath,
    unzipChecked: unzipChecked,
    decodeLevelMeta: decodeLevelMeta,
    computeResetSelection: computeResetSelection,
    applyChunkReset: applyChunkReset
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ChunkRepairCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
