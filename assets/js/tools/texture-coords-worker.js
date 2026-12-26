/* AntigleForge — Same-origin Web Worker for parallel texture-rotation & offset scans. */
importScripts('./texture-coords-core.js');

var C = self.TextureCoordsCore;

function countMismatches(sampler, x, y, z, dxArr, dyArr, dzArr, maskArr, count, limit) {
  var mm = 0;
  for (var i = 0; i < count; i++) {
    var idx = sampler((x + dxArr[i]) | 0, (y + dyArr[i]) | 0, (z + dzArr[i]) | 0, 16);
    if (((maskArr[i] >>> idx) & 1) === 0) {
      mm++;
      if (mm > limit) return mm;
    }
  }
  return mm;
}

function countMismatchesV1(x, y, z, dxArr, dyArr, dzArr, maskArr, count, limit) {
  var mm = 0;
  for (var i = 0; i < count; i++) {
    var bx = (x + dxArr[i]) | 0;
    var by = (y + dyArr[i]) | 0;
    var bz = (z + dzArr[i]) | 0;
    var s = (Math.imul(bx, 3129871) ^ Math.imul(bz, 116129781) ^ by) | 0;
    var v = (Math.imul(Math.imul(s, s), 42317861) + Math.imul(s, 11)) >> 16;
    var idx = (v < 0 ? -v : v) & 15;
    if (((maskArr[i] >>> idx) & 1) === 0) {
      mm++;
      if (mm > limit) return mm;
    }
  }
  return mm;
}

function inBounds(val, bits, start, end) {
  var mask = (1 << bits) - 1;
  var dist = ((val - start) >>> 0) & mask;
  return start + dist < end;
}

function acceptsOffset(seed, bits, px, py, pz) {
  if (bits > 16) {
    var kx = bits >= 20 ? 4 : bits - 16;
    var vx = (seed >>> 16) & ((1 << kx) - 1);
    if (((px[kx] >>> vx) & 1) === 0) return false;
  }
  if (bits > 20) {
    var ky = bits >= 24 ? 4 : bits - 20;
    var vy = (seed >>> 20) & ((1 << ky) - 1);
    if (((py[ky] >>> vy) & 1) === 0) return false;
  }
  if (bits > 24) {
    var kz = bits >= 28 ? 4 : bits - 24;
    var vz = (seed >>> 24) & ((1 << kz) - 1);
    if (((pz[kz] >>> vz) & 1) === 0) return false;
  }
  return true;
}

function prepareOffsetConstraints(offsets, direction) {
  var merged = new Map();
  for (var i = 0; i < offsets.length; i++) {
    var o = offsets[i];
    var key = o.x + ',' + o.z;
    var masks = merged.get(key) || [0xffff, 0xffff, 0xffff];
    for (var a = 0; a < 3; a++) masks[a] &= C.nibbleMask(o.nibbles[a], Boolean(o.dripstone && a !== 1));
    if (masks[0] === 0 || masks[1] === 0 || masks[2] === 0) {
      throw new Error('Contradictory block offsets at (' + o.x + ', ' + o.z + ')');
    }
    merged.set(key, masks);
  }
  var items = [];
  merged.forEach(function (masks, key) {
    var parts = key.split(',');
    var rawDx = Number(parts[0]), rawDz = Number(parts[1]);
    var dx = rawDx, dz = rawDz, mx = masks[0], my = masks[1], mz = masks[2];
    if (direction === 90) { dx = -rawDz; dz = rawDx; mx = C.reverse16(masks[2]); mz = masks[0]; }
    else if (direction === 180) { dx = -rawDx; dz = -rawDz; mx = C.reverse16(masks[0]); mz = C.reverse16(masks[2]); }
    else if (direction === 270) { dx = rawDz; dz = -rawDx; mx = masks[2]; mz = C.reverse16(masks[0]); }
    items.push({
      dx: dx | 0,
      dz: dz | 0,
      px: C.nibblePrefixes(mx),
      py: C.nibblePrefixes(my),
      pz: C.nibblePrefixes(mz),
      score: C.popcount16(mx) * 256 + C.popcount16(my) * 16 + C.popcount16(mz),
    });
  });
  items.sort(function (a, b) { return a.score - b.score; });
  return items;
}

self.onmessage = function (ev) {
  var msg = ev.data;
  try {
    var mode = msg.mode;
    var alg = msg.algorithm;
    var sampler = C.getSampler(alg);
    var isV1 = alg === 'Vanilla-1';
    var yStart = msg.yRange[0] | 0, yEnd = msg.yRange[1] | 0;
    var xMin = msg.xRange[0], xMax = msg.xRange[1];
    var zMin = msg.zRange[0], zMax = msg.zRange[1];
    var errTol = msg.errorTolerance || 0;
    var maxMatches = msg.maxMatches || 60;
    var emitted = 0;

    var packedDirs = msg.compiledDirs.map(function (cd) {
      var n = cd.constraints.length;
      var dxArr = new Int32Array(n);
      var dyArr = new Int32Array(n);
      var dzArr = new Int32Array(n);
      var maskArr = new Uint16Array(n);
      for (var i = 0; i < n; i++) {
        dxArr[i] = cd.constraints[i].x | 0;
        dyArr[i] = cd.constraints[i].y | 0;
        dzArr[i] = cd.constraints[i].z | 0;
        maskArr[i] = cd.constraints[i].mask & 0xffff;
      }
      return {
        direction: cd.direction,
        forcedErrors: cd.forcedErrors,
        dxArr: dxArr, dyArr: dyArr, dzArr: dzArr, maskArr: maskArr,
        count: n,
        limit: errTol - cd.forcedErrors,
      };
    });

    if (mode === 'texture') {
      var yLen = yEnd - yStart;
      var activeDirs = packedDirs.filter(function (d) { return d.limit >= 0; });
      for (var t = 0; t < msg.tasks.length; t++) {
        var tile = msg.tasks[t];
        var matches = [];
        var scanned = (tile.x1 - tile.x0) * (tile.z1 - tile.z0) * yLen * packedDirs.length;
        for (var d = 0; d < activeDirs.length; d++) {
          var pd = activeDirs[d];
          for (var x = tile.x0; x < tile.x1; x++) {
            for (var z = tile.z0; z < tile.z1; z++) {
              for (var y = yStart; y < yEnd; y++) {
                var mm = isV1
                  ? countMismatchesV1(x, y, z, pd.dxArr, pd.dyArr, pd.dzArr, pd.maskArr, pd.count, pd.limit)
                  : countMismatches(sampler, x, y, z, pd.dxArr, pd.dyArr, pd.dzArr, pd.maskArr, pd.count, pd.limit);
                if (mm <= pd.limit) {
                  matches.push({ algorithm: alg, x: x, y: y, z: z, direction: pd.direction, mismatches: mm + pd.forcedErrors });
                  emitted++;
                  if (emitted >= maxMatches) break;
                }
              }
              if (emitted >= maxMatches) break;
            }
            if (emitted >= maxMatches) break;
          }
          if (emitted >= maxMatches) break;
        }
        self.postMessage({ type: 'progress', jobId: msg.jobId, algorithm: alg, scanned: scanned, matches: matches });
        if (emitted >= maxMatches) break;
      }
    } else if (mode === 'offset') {
      var hasFilter = packedDirs.some(function (p) { return p.count > 0; });
      var zSpan = Math.min(zMax - zMin, 65536);
      var dirCache = packedDirs.map(function (pd) {
        return { pd: pd, oc: prepareOffsetConstraints(msg.offsets, pd.direction) };
      });

      var lift = function (x, z, bits, dirEntry, matches) {
        if (emitted >= maxMatches) return;
        var oc = dirEntry.oc;
        if (bits === 28) {
          var sx = (x << 4) >> 4;
          var sz = (z << 4) >> 4;
          if (sx < xMin || sx >= xMax || sz < zMin || sz >= zMax) return;
          if (!hasFilter) {
            matches.push({ algorithm: alg, x: sx, y: null, z: sz, direction: dirEntry.pd.direction, mismatches: 0 });
            emitted++;
            return;
          }
          var pd = dirEntry.pd;
          if (pd.limit < 0) return;
          for (var y = yStart; y < yEnd; y++) {
            var mm = isV1
              ? countMismatchesV1(sx, y, sz, pd.dxArr, pd.dyArr, pd.dzArr, pd.maskArr, pd.count, pd.limit)
              : countMismatches(sampler, sx, y, sz, pd.dxArr, pd.dyArr, pd.dzArr, pd.maskArr, pd.count, pd.limit);
            if (mm <= pd.limit) {
              matches.push({ algorithm: alg, x: sx, y: y, z: sz, direction: pd.direction, mismatches: mm + pd.forcedErrors });
              emitted++;
              if (emitted >= maxMatches) return;
            }
          }
          return;
        }
        var toggles = 3;
        if (bits === 16) {
          for (var i = 0; i < oc.length; i++) {
            var c = oc[i];
            var allowed = c.px[1];
            var s = C.coordSeedOffset32((x + c.dx) | 0, (z + c.dz) | 0);
            if ((s >>> 16) & 1) allowed = ((allowed & 1) << 1) | (allowed >>> 1);
            toggles &= allowed;
            if (toggles === 0) return;
          }
        }
        var nextBits = bits + 1;
        var bitVal = 1 << bits;
        for (var opt = 0; opt < 4; opt++) {
          if ((toggles & (1 << ((opt & 1) ^ (opt >>> 1)))) === 0) continue;
          var nx = (x | ((opt & 1) ? bitVal : 0)) >>> 0;
          var nz = (z | ((opt >>> 1) ? bitVal : 0)) >>> 0;
          if (!inBounds(nx, nextBits, xMin, xMax) || !inBounds(nz, nextBits, zMin, zMax)) continue;
          var ok = true;
          for (var j = 0; j < oc.length; j++) {
            var cj = oc[j];
            var sj = C.coordSeedOffset32((nx + cj.dx) | 0, (nz + cj.dz) | 0);
            if (!acceptsOffset(sj, nextBits, cj.px, cj.py, cj.pz)) { ok = false; break; }
          }
          if (ok) lift(nx, nz, nextBits, dirEntry, matches);
        }
      };

      for (var tk = 0; tk < msg.tasks.length; tk++) {
        var task = msg.tasks[tk];
        var de = dirCache[task.dirIdx];
        var mOut = [];
        for (var xi = task.x0; xi < task.x1; xi++) {
          var xr = ((xMin + xi) >>> 0) & 0xffff;
          for (var zi = 0; zi < zSpan; zi++) {
            var zr = ((zMin + zi) >>> 0) & 0xffff;
            lift(xr, zr, 16, de, mOut);
            if (emitted >= maxMatches) break;
          }
          if (emitted >= maxMatches) break;
        }
        self.postMessage({ type: 'progress', jobId: msg.jobId, algorithm: alg, scanned: (task.x1 - task.x0) * zSpan, matches: mOut });
        if (emitted >= maxMatches) break;
      }
    }
    self.postMessage({ type: 'done', jobId: msg.jobId, algorithm: alg });
  } catch (err) {
    self.postMessage({ type: 'error', jobId: msg.jobId, message: err.message || String(err) });
  }
};
