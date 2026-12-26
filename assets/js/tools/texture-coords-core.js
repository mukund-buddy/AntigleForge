/* AntigleForge — Texture Rotation & Block Offset Coordinate Engine
 * 100% client-side classic script (works in main thread, Web Workers via importScripts, and Node).
 * Exposes globalThis.TextureCoordsCore.
 */
(function (global) {
  'use strict';

  var ALGORITHMS = ['Vanilla-3', 'Vanilla-2', 'Vanilla-1', 'Sodium-2', 'Sodium-1'];
  var ALGORITHM_META = {
    'Vanilla-3': { label: 'Vanilla-3 (MC 1.21.2+)', short: '1.21.2+' },
    'Vanilla-2': { label: 'Vanilla-2 (MC 1.13–1.21.1)', short: '1.13–1.21.1' },
    'Vanilla-1': { label: 'Vanilla-1 (MC ≤ 1.12.2)', short: '≤1.12.2' },
    'Sodium-2': { label: 'Sodium-2 (4.2–4.8 / MC 1.19–1.19.3)', short: 'Sodium 4.2–4.8' },
    'Sodium-1': { label: 'Sodium-1 (1.0–4.1 / MC 1.16–1.18.2)', short: 'Sodium 1.0–4.1' },
  };
  var FACES = ['up', 'down', 'north', 'south', 'east', 'west'];

  // Netherrack visible raw-PNG rotations for model indices 0..15.
  // Face order: up, down, north, south, east, west.
  var NETHERRACK_FACE_ROTATIONS = [
    [0, 0, 0, 0, 0, 0],
    [0, 2, 2, 0, 1, 3],
    [0, 0, 2, 2, 2, 2],
    [2, 0, 2, 0, 3, 1],
    [1, 3, 0, 0, 0, 0],
    [1, 1, 3, 1, 2, 0],
    [1, 3, 2, 2, 2, 2],
    [3, 3, 1, 3, 2, 0],
    [2, 2, 0, 0, 0, 0],
    [2, 0, 0, 2, 3, 1],
    [2, 2, 2, 2, 2, 2],
    [0, 2, 0, 2, 1, 3],
    [3, 1, 0, 0, 0, 0],
    [3, 3, 1, 3, 0, 2],
    [3, 1, 2, 2, 2, 2],
    [1, 1, 3, 1, 0, 2],
  ];

  // 64-bit constants split into unsigned (lo, hi) 32-bit halves.
  var JAVA_MULT_LO = 0xdeece66d, JAVA_MULT_HI = 0x00000005, JAVA_MASK_HI = 0x0000ffff;
  var NEXTLONG_A_LO = 0xb4600a69, NEXTLONG_A_HI = 0x0000bb20;
  var NEXTLONG_B_LO = 0x942de6ba, NEXTLONG_B_HI = 0x00000040;
  var SODIUM_PHI_LO = 0x7f4a7c15, SODIUM_PHI_HI = 0x9e3779b9;
  var SODIUM_PHI2_LO = 0xfe94f82a, SODIUM_PHI2_HI = 0x3c6ef372;
  var SM1_LO = 0x1ce4e5b9, SM1_HI = 0xbf58476d;
  var SM2_LO = 0x133111eb, SM2_HI = 0x94d049bb;
  var MM1_LO = 0xed558ccd, MM1_HI = 0xff51afd7;
  var MM2_LO = 0x1a85ec53, MM2_HI = 0xc4ceb9fe;
  var X_XOR_LO = 0xf3bcc909, X_XOR_HI = 0x6a09e667;
  var X_SUB_LO = 0x80b583eb, X_SUB_HI = 0x61c88646;

  var _rLo = 0, _rHi = 0;

  function mul64(aLo, aHi, bLo, bHi) {
    var a0 = aLo & 0xffff, a1 = aLo >>> 16;
    var b0 = bLo & 0xffff, b1 = bLo >>> 16;
    var c0 = a0 * b0;
    var c1 = (c0 >>> 16) + a0 * b1;
    var c2 = (c1 >>> 16) + a1 * b1;
    var d1 = (c1 & 0xffff) + a1 * b0;
    _rLo = ((d1 << 16) | (c0 & 0xffff)) >>> 0;
    _rHi = (c2 + (d1 >>> 16) + Math.imul(aLo, bHi) + Math.imul(aHi, bLo)) >>> 0;
  }

  function add64(aLo, aHi, bLo, bHi) {
    var lo = (aLo + bLo) >>> 0;
    _rLo = lo;
    _rHi = (aHi + bHi + (lo < aLo ? 1 : 0)) >>> 0;
  }

  function sub64(aLo, aHi, bLo, bHi) {
    var lo = (aLo - bLo) >>> 0;
    _rLo = lo;
    _rHi = (aHi - bHi - (aLo < bLo ? 1 : 0)) >>> 0;
  }

  function coordSeed64IntoRegs(x, y, z) {
    var xl = Math.imul(x, 3129871) >>> 0;
    var xh = ((xl | 0) >> 31) >>> 0;
    var yLo = y >>> 0;
    var yHi = ((y | 0) >> 31) >>> 0;
    var zLo = z >>> 0;
    var zHi = ((z | 0) >> 31) >>> 0;
    mul64(zLo, zHi, 116129781, 0);
    var sLo = (xl ^ _rLo ^ yLo) >>> 0;
    var sHi = (xh ^ _rHi ^ yHi) >>> 0;
    mul64(sLo, sHi, sLo, sHi);
    mul64(_rLo, _rHi, 42317861, 0);
    var t1Lo = _rLo, t1Hi = _rHi;
    mul64(sLo, sHi, 11, 0);
    add64(t1Lo, t1Hi, _rLo, _rHi);
    _rLo = ((_rLo >>> 16) | (_rHi << 16)) >>> 0;
    _rHi = ((_rHi | 0) >> 16) >>> 0;
  }

  function coordSeedLegacy(x, y, z) {
    var seed = (Math.imul(x, 3129871) ^ Math.imul(z, 116129781) ^ y) | 0;
    return (Math.imul(Math.imul(seed, seed), 42317861) + Math.imul(seed, 11)) >> 16;
  }

  function coordSeedOffset32(x, z) {
    var seed = (Math.imul(x, 3129871) ^ Math.imul(z, 116129781)) | 0;
    return (Math.imul(Math.imul(seed, seed), 42317861) + Math.imul(seed, 11)) >>> 0;
  }

  function sampleOffsetNibbles(x, z) {
    var seed = coordSeedOffset32(x, z) >>> 16;
    return [seed & 0xf, (seed >>> 4) & 0xf, (seed >>> 8) & 0xf];
  }

  function nibbleToDisplacement(nibble, dripstone) {
    var f = Math.fround(Math.fround(nibble) / Math.fround(15));
    var raw = (f - 0.5) * 0.5;
    if (dripstone) return Math.max(-0.125, Math.min(0.125, raw));
    return raw;
  }

  function absMod(val32, variants) {
    var v = val32 | 0;
    var abs = v < 0 ? (-v) >>> 0 : v >>> 0;
    return abs % variants;
  }

  function staffordMix13(lo, hi) {
    var xLo = (lo ^ ((lo >>> 30) | (hi << 2))) >>> 0;
    var xHi = (hi ^ (hi >>> 30)) >>> 0;
    mul64(xLo, xHi, SM1_LO, SM1_HI);
    xLo = (_rLo ^ ((_rLo >>> 27) | (_rHi << 5))) >>> 0;
    xHi = (_rHi ^ (_rHi >>> 27)) >>> 0;
    mul64(xLo, xHi, SM2_LO, SM2_HI);
    _rLo = (_rLo ^ ((_rLo >>> 31) | (_rHi << 1))) >>> 0;
    _rHi = (_rHi ^ (_rHi >>> 31)) >>> 0;
  }

  function sampleVanilla1(x, y, z, variants) {
    return absMod(coordSeedLegacy(x, y, z), variants || 4);
  }

  function sampleVanilla2(x, y, z, variants) {
    coordSeed64IntoRegs(x, y, z);
    var sLo = (_rLo ^ JAVA_MULT_LO) >>> 0;
    var sHi = (_rHi ^ JAVA_MULT_HI) & JAVA_MASK_HI;
    mul64(sLo, sHi, NEXTLONG_A_LO, NEXTLONG_A_HI);
    add64(_rLo, _rHi, NEXTLONG_B_LO, NEXTLONG_B_HI);
    var hi = _rHi & JAVA_MASK_HI;
    var val32 = ((_rLo >>> 16) | (hi << 16)) | 0;
    return absMod(val32, variants || 4);
  }

  function sampleVanilla3(x, y, z, variants) {
    var v = variants || 4;
    coordSeed64IntoRegs(x, y, z);
    var sLo = (_rLo ^ JAVA_MULT_LO) >>> 0;
    var sHi = (_rHi ^ JAVA_MULT_HI) & JAVA_MASK_HI;
    if ((v & (v - 1)) === 0) {
      mul64(sLo, sHi, JAVA_MULT_LO, JAVA_MULT_HI);
      add64(_rLo, _rHi, 11, 0);
      var hi = _rHi & JAVA_MASK_HI;
      var shift = 48 - (31 - Math.clz32(v));
      if (shift >= 32) return (hi >>> (shift - 32)) >>> 0;
      return ((_rLo >>> shift) | (hi << (32 - shift))) >>> 0;
    }
    for (;;) {
      mul64(sLo, sHi, JAVA_MULT_LO, JAVA_MULT_HI);
      add64(_rLo, _rHi, 11, 0);
      sLo = _rLo;
      sHi = _rHi & JAVA_MASK_HI;
      var bits = ((sLo >>> 17) | (sHi << 15)) >>> 0;
      var value = bits % v;
      if (((bits - value + v - 1) | 0) >= 0) return value;
    }
  }

  function sampleSodium1(x, y, z, variants) {
    coordSeed64IntoRegs(x, y, z);
    var lo = (_rLo ^ (_rHi >>> 1)) >>> 0;
    var hi = _rHi;
    mul64(lo, hi, MM1_LO, MM1_HI);
    lo = (_rLo ^ (_rHi >>> 1)) >>> 0;
    hi = _rHi;
    mul64(lo, hi, MM2_LO, MM2_HI);
    var baseLo = (_rLo ^ (_rHi >>> 1)) >>> 0;
    var baseHi = _rHi;
    add64(baseLo, baseHi, SODIUM_PHI_LO, SODIUM_PHI_HI);
    staffordMix13(_rLo, _rHi);
    var fLo = _rLo;
    add64(baseLo, baseHi, SODIUM_PHI2_LO, SODIUM_PHI2_HI);
    staffordMix13(_rLo, _rHi);
    return absMod((fLo + _rLo) | 0, variants || 4);
  }

  function sampleSodium2(x, y, z, variants) {
    coordSeed64IntoRegs(x, y, z);
    var baseLo = (_rLo ^ X_XOR_LO) >>> 0;
    var baseHi = (_rHi ^ X_XOR_HI) >>> 0;
    staffordMix13(baseLo, baseHi);
    var lowLo = _rLo, lowHi = _rHi;
    sub64(baseLo, baseHi, X_SUB_LO, X_SUB_HI);
    staffordMix13(_rLo, _rHi);
    add64(lowLo, lowHi, _rLo, _rHi);
    var rotLo = ((_rLo << 17) | (_rHi >>> 15)) >>> 0;
    return absMod((rotLo + lowLo) | 0, variants || 4);
  }

  function getSampler(alg) {
    switch (alg) {
      case 'Vanilla-1': return sampleVanilla1;
      case 'Vanilla-2': return sampleVanilla2;
      case 'Vanilla-3': return sampleVanilla3;
      case 'Sodium-1': return sampleSodium1;
      case 'Sodium-2': return sampleSodium2;
      default: throw new Error('Unknown algorithm: ' + alg);
    }
  }

  function sampleTexture(alg, x, y, z, variants) {
    return getSampler(alg)(x, y, z, variants || 4);
  }

  function visibleFourWay(alg, idx) {
    return alg === 'Vanilla-3' ? (idx >>> 2) : (idx & 3);
  }

  function rotateXZ(x, z, direction) {
    var turns = (((direction % 360) + 360) % 360) / 90;
    if (turns === 1) return [-z, x];
    if (turns === 2) return [-x, -z];
    if (turns === 3) return [z, -x];
    return [x, z];
  }

  function rotateFaceY(face, turns) {
    var cycle = ['north', 'east', 'south', 'west'];
    var idx = cycle.indexOf(face);
    return idx === -1 ? face : cycle[(idx + turns) & 3];
  }

  function acceptanceMask(obs, alg) {
    var mask = 0;
    for (var i = 0; i < 16; i++) {
      var ok = false;
      if (obs.kind === 'top') ok = visibleFourWay(alg, i) === obs.variant;
      else if (obs.kind === 'side') ok = (visibleFourWay(alg, i) & 1) === obs.variant;
      else if (obs.kind === 'netherrack') ok = NETHERRACK_FACE_ROTATIONS[i][FACES.indexOf(obs.face)] === obs.variant;
      if (ok) mask |= 1 << i;
    }
    return mask;
  }

  function rotateObservation(obs, direction) {
    var turns = (((direction % 360) + 360) % 360) / 90;
    var xz = rotateXZ(obs.x, obs.z, direction);
    if (obs.kind === 'top') {
      return { x: xz[0], y: obs.y, z: xz[1], kind: 'top', face: 'up', variant: (obs.variant + turns) & 3 };
    }
    if (obs.kind === 'side') {
      return { x: xz[0], y: obs.y, z: xz[1], kind: 'side', face: obs.face || 'north', variant: obs.variant };
    }
    var variant = obs.variant;
    if (obs.face === 'up') variant = (variant + turns) & 3;
    else if (obs.face === 'down') variant = (variant + 4 - turns) & 3;
    return { x: xz[0], y: obs.y, z: xz[1], kind: 'netherrack', face: rotateFaceY(obs.face, turns), variant: variant };
  }

  function popcount16(n) {
    var x = n & 0xffff;
    x -= (x >>> 1) & 0x5555;
    x = (x & 0x3333) + ((x >>> 2) & 0x3333);
    x = (x + (x >>> 4)) & 0x0f0f;
    return (x + (x >>> 8)) & 0x1f;
  }

  function reverse16(n) {
    var r = 0;
    for (var i = 0; i < 16; i++) if ((n >>> i) & 1) r |= 1 << (15 - i);
    return r;
  }

  function nibbleMask(nibble, clipped) {
    if (nibble === null || nibble === undefined) return 0xffff;
    if (clipped && nibble >= 0 && nibble <= 3) return 0x000f;
    if (clipped && nibble >= 12 && nibble <= 15) return 0xf000;
    return 1 << nibble;
  }

  function nibblePrefixes(accepted) {
    var out = [0, 0, 0, 0, 0];
    for (var b = 0; b <= 4; b++) {
      var low = (1 << b) - 1, p = 0;
      for (var n = 0; n < 16; n++) if ((accepted >>> n) & 1) p |= 1 << (n & low);
      out[b] = p;
    }
    return out;
  }

  function compileDirection(observations, alg, direction) {
    var byPos = new Map();
    for (var i = 0; i < observations.length; i++) {
      var obs = rotateObservation(observations[i], direction);
      var key = obs.x + ',' + obs.y + ',' + obs.z;
      var fam = obs.kind === 'netherrack' ? 'netherrack' : 'standard';
      var mask = acceptanceMask(obs, alg);
      var entry = byPos.get(key);
      if (!entry) {
        entry = { x: obs.x, y: obs.y, z: obs.z, family: fam, mask: 0xffff };
        byPos.set(key, entry);
      } else if (entry.family !== fam) {
        throw new Error('Block (' + obs.x + ', ' + obs.y + ', ' + obs.z + ') mixes standard and netherrack observations');
      }
      entry.mask &= mask;
    }
    var forcedErrors = 0;
    var constraints = [];
    byPos.forEach(function (entry) {
      if (entry.mask === 0) forcedErrors++;
      else if (entry.mask !== 0xffff) constraints.push({ x: entry.x, y: entry.y, z: entry.z, mask: entry.mask });
    });
    constraints.sort(function (a, b) { return popcount16(a.mask) - popcount16(b.mask); });
    return { direction: direction, constraints: constraints, forcedErrors: forcedErrors };
  }

  function computeEntropy(cfg) {
    var filter = cfg.filter || [];
    var offsets = cfg.offsets || [];
    var alg = cfg.algorithm || 'Vanilla-3';
    var dirs = cfg.directions && cfg.directions.length ? cfg.directions : [0];
    var errTol = cfg.errorTolerance || 0;
    var dx = Math.max(0, cfg.xRange[1] - cfg.xRange[0]);
    var dy = Math.max(0, cfg.yRange[1] - cfg.yRange[0]);
    var dz = Math.max(0, cfg.zRange[1] - cfg.zRange[0]);

    var offsetBits = 0;
    if (offsets.length) {
      var merged = new Map();
      for (var i = 0; i < offsets.length; i++) {
        var o = offsets[i];
        var key = o.x + ',' + o.z;
        var m = merged.get(key) || [0xffff, 0xffff, 0xffff];
        for (var a = 0; a < 3; a++) m[a] &= nibbleMask(o.nibbles[a], Boolean(o.dripstone && a !== 1));
        merged.set(key, m);
      }
      merged.forEach(function (m) {
        for (var a = 0; a < 3; a++) {
          var c = popcount16(m[a]);
          if (c > 0) offsetBits += Math.log2(16 / c);
        }
      });
    }

    var textureBits = 0;
    var probs = [];
    if (filter.length) {
      var comp = compileDirection(filter, alg, 0);
      for (var j = 0; j < comp.constraints.length; j++) {
        var p = popcount16(comp.constraints[j].mask) / 16;
        probs.push(p);
        textureBits += -Math.log2(p);
      }
    }

    var pTexPass = 1;
    if (probs.length) {
      var dp = new Array(errTol + 1).fill(0);
      dp[0] = 1;
      for (var k = 0; k < probs.length; k++) {
        var pk = probs[k];
        var next = new Array(errTol + 1).fill(0);
        for (var e = 0; e <= errTol; e++) {
          next[e] += dp[e] * pk;
          if (e + 1 <= errTol) next[e + 1] += dp[e] * (1 - pk);
        }
        dp = next;
      }
      pTexPass = dp.reduce(function (s, v) { return s + v; }, 0);
    }

    var columns = dx * dz * dirs.length;
    var positions = filter.length ? columns * dy : columns;
    var passProb = Math.pow(2, -offsetBits) * pTexPass;
    var expectedFalsePositives = positions * passProb;
    return {
      columns: columns,
      positions: positions,
      offsetBits: Number(offsetBits.toFixed(2)),
      textureBits: Number(textureBits.toFixed(2)),
      effectiveBits: Number((-Math.log2(Math.max(passProb, Number.MIN_VALUE))).toFixed(2)),
      expectedFalsePositives: expectedFalsePositives,
      uniqueChanceIfInside: Math.exp(-expectedFalsePositives),
    };
  }

  function serializeConfig(cfg) {
    var lines = [
      '# Exported by AntigleForge Texture Coords Finder (compatible with ALaggyDev/CoordsFinder)',
      'algorithm = ' + (cfg.algorithm || 'Vanilla-3'),
      'scanOrder = ' + (cfg.scanOrder || 'spiral'),
      'directions = [' + (cfg.directions || [0]).join(', ') + ']',
      '',
      'xRange = (' + cfg.xRange[0] + ', ' + cfg.xRange[1] + ')',
      'yRange = (' + cfg.yRange[0] + ', ' + cfg.yRange[1] + ')',
      'zRange = (' + cfg.zRange[0] + ', ' + cfg.zRange[1] + ')',
      '',
      'errorTolerance = ' + (cfg.errorTolerance || 0),
      'cpuTileSize = (1024, 1024)',
      'gpuTileSize = (8192, 8192)',
      'verbose = false',
    ];
    if (cfg.filter && cfg.filter.length) {
      lines.push('', '[filter]', '# x y z | variant [side|netherrack-<face>]');
      for (var i = 0; i < cfg.filter.length; i++) {
        var f = cfg.filter[i];
        var suf = f.kind === 'side' ? ' side' : (f.kind === 'netherrack' ? ' netherrack-' + f.face : '');
        lines.push(f.x + ' ' + f.y + ' ' + f.z + ' | ' + f.variant + suf);
      }
    }
    if (cfg.offsets && cfg.offsets.length) {
      lines.push('', '[offsets]', '# x y z | X Y Z seed nibbles (0..15 or *) [dripstone]');
      for (var j = 0; j < cfg.offsets.length; j++) {
        var o = cfg.offsets[j];
        var nibs = o.nibbles.map(function (v) { return (v === null || v === undefined) ? '*' : String(v); }).join(' ');
        lines.push(o.x + ' ' + o.y + ' ' + o.z + ' | ' + nibs + (o.dripstone ? ' dripstone' : ''));
      }
    }
    lines.push('');
    return lines.join('\n');
  }

  // -------------------------------------------------------------------------
  // 4-Point Projective Homography & Normalized Cross-Correlation Auto-Detector
  // Maps unit square (0,0)-(1,0)-(1,1)-(0,1) -> corners [TL, TR, BR, BL]
  // -------------------------------------------------------------------------
  function solveLinear8(A, b) {
    var n = 8;
    var M = A.map(function (row, i) { return row.concat([b[i]]); });
    for (var col = 0; col < n; col++) {
      var pivot = col;
      for (var r = col + 1; r < n; r++) {
        if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
      }
      if (Math.abs(M[pivot][col]) < 1e-12) throw new Error('Corners are collinear — click 4 distinct corners of the patch.');
      var tmp = M[col]; M[col] = M[pivot]; M[pivot] = tmp;
      var div = M[col][col];
      for (var c = col; c <= n; c++) M[col][c] /= div;
      for (var r2 = 0; r2 < n; r2++) {
        if (r2 === col) continue;
        var factor = M[r2][col];
        for (var c2 = col; c2 <= n; c2++) M[r2][c2] -= factor * M[col][c2];
      }
    }
    return M.map(function (row) { return row[n]; });
  }

  function computeHomography(corners) {
    var src = [[0, 0], [1, 0], [1, 1], [0, 1]];
    var A = [], b = [];
    for (var i = 0; i < 4; i++) {
      var u = src[i][0], v = src[i][1];
      var x = corners[i].x, y = corners[i].y;
      A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
      b.push(y);
    }
    var h = solveLinear8(A, b);
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function applyHomography(H, u, v) {
    var w = H[6] * u + H[7] * v + H[8];
    return {
      x: (H[0] * u + H[1] * v + H[2]) / w,
      y: (H[3] * u + H[4] * v + H[5]) / w,
    };
  }

  function sampleBilinearRGB(imgData, fx, fy) {
    var w = imgData.width, h = imgData.height, d = imgData.data;
    var x = Math.max(0, Math.min(w - 1.001, fx));
    var y = Math.max(0, Math.min(h - 1.001, fy));
    var x0 = Math.floor(x), y0 = Math.floor(y);
    var tx = x - x0, ty = y - y0;
    var i00 = (y0 * w + x0) * 4;
    var i10 = i00 + 4;
    var i01 = i00 + w * 4;
    var i11 = i01 + 4;
    var w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    return [
      d[i00] * w00 + d[i10] * w10 + d[i01] * w01 + d[i11] * w11,
      d[i00 + 1] * w00 + d[i10 + 1] * w10 + d[i01 + 1] * w01 + d[i11 + 1] * w11,
      d[i00 + 2] * w00 + d[i10 + 2] * w10 + d[i01 + 2] * w01 + d[i11 + 2] * w11,
    ];
  }

  // Extract a clean tileSize×tileSize RGB patch using perspective warp.
  function warpCellTile(imgData, H, dx, dz, cols, rows, tileSize, inset) {
    var sz = tileSize || 16;
    var pad = inset !== undefined ? inset : 0.04;
    var out = new Float32Array(sz * sz * 3);
    for (var py = 0; py < sz; py++) {
      var ly = pad + ((py + 0.5) / sz) * (1 - 2 * pad);
      var v = (dz + ly) / rows;
      for (var px = 0; px < sz; px++) {
        var lx = pad + ((px + 0.5) / sz) * (1 - 2 * pad);
        var u = (dx + lx) / cols;
        var p = applyHomography(H, u, v);
        var rgb = sampleBilinearRGB(imgData, p.x, p.y);
        var idx = (py * sz + px) * 3;
        out[idx] = rgb[0];
        out[idx + 1] = rgb[1];
        out[idx + 2] = rgb[2];
      }
    }
    return out;
  }

  function tileToGrayNorm(tile, sz) {
    var n = sz * sz;
    var lum = new Float32Array(n);
    var sum = 0;
    for (var i = 0; i < n; i++) {
      var k = i * 3;
      var y = 0.299 * tile[k] + 0.587 * tile[k + 1] + 0.114 * tile[k + 2];
      lum[i] = y;
      sum += y;
    }
    var mean = sum / n;
    var sq = 0;
    for (var j = 0; j < n; j++) {
      lum[j] -= mean;
      sq += lum[j] * lum[j];
    }
    return { lum: lum, norm: Math.sqrt(sq) || 1 };
  }

  // Rotate a tileSize×tileSize RGB float tile by rot*90° clockwise.
  function rotateTileRGB(tile, sz, rot) {
    var r = ((rot % 4) + 4) % 4;
    if (r === 0) return tile;
    var out = new Float32Array(tile.length);
    for (var y = 0; y < sz; y++) {
      for (var x = 0; x < sz; x++) {
        var sx = x, sy = y;
        if (r === 1) { sx = y; sy = sz - 1 - x; }
        else if (r === 2) { sx = sz - 1 - x; sy = sz - 1 - y; }
        else if (r === 3) { sx = sz - 1 - y; sy = x; }
        var di = (y * sz + x) * 3;
        var si = (sy * sz + sx) * 3;
        out[di] = tile[si];
        out[di + 1] = tile[si + 1];
        out[di + 2] = tile[si + 2];
      }
    }
    return out;
  }

  // Score candidate tile against rotated versions of reference tile (mean-centered NCC).
  function matchTileRotation(candidateRGB, refRGB, sz) {
    var cand = tileToGrayNorm(candidateRGB, sz);
    var scores = [0, 0, 0, 0];
    for (var rot = 0; rot < 4; rot++) {
      var ref = tileToGrayNorm(rotateTileRGB(refRGB, sz, rot), sz);
      var dot = 0;
      for (var i = 0; i < sz * sz; i++) dot += cand.lum[i] * ref.lum[i];
      scores[rot] = dot / (cand.norm * ref.norm);
    }
    var best = 0, second = -2;
    for (var k = 1; k < 4; k++) {
      if (scores[k] > scores[best]) {
        second = scores[best];
        best = k;
      } else if (scores[k] > second) {
        second = scores[k];
      }
    }
    var bestScore = scores[best];
    var margin = Math.max(0, bestScore - second);
    // Combine correlation strength and separation from runner-up rotation into 0..100%.
    var strength = Math.max(0, Math.min(1, (bestScore - 0.1) / 0.8));
    var sep = Math.max(0, Math.min(1, margin / 0.35));
    var confidence = Math.round(strength * (0.35 + 0.65 * sep) * 100);
    return { rotation: best, score: bestScore, secondScore: second, scores: scores, confidence: confidence };
  }

  // Detect rotations for an entire cols×rows grid given screenshot ImageData + 4 corners.
  // If refRGB is omitted, cell (refX, refZ) becomes the 0° self-reference (works with zero external assets).
  function detectGridRotations(imgData, corners, cols, rows, opts) {
    var o = opts || {};
    var tileSize = o.tileSize || 16;
    var inset = o.inset !== undefined ? o.inset : 0.04;
    var H = computeHomography(corners);
    var tiles = [];
    for (var dz = 0; dz < rows; dz++) {
      for (var dx = 0; dx < cols; dx++) {
        tiles.push({ dx: dx, dz: dz, rgb: warpCellTile(imgData, H, dx, dz, cols, rows, tileSize, inset) });
      }
    }
    var refX = o.refX || 0, refZ = o.refZ || 0;
    var refTile = o.refRGB;
    if (!refTile) {
      var found = tiles.find(function (t) { return t.dx === refX && t.dz === refZ; }) || tiles[0];
      refTile = found.rgb;
    }
    return tiles.map(function (t) {
      var isSelfRef = !o.refRGB && t.dx === refX && t.dz === refZ;
      var m = isSelfRef
        ? { rotation: 0, score: 1, secondScore: 0, scores: [1, 0, 0, 0], confidence: 100 }
        : matchTileRotation(t.rgb, refTile, tileSize);
      return {
        dx: t.dx,
        dz: t.dz,
        rotation: m.rotation,
        confidence: m.confidence,
        score: m.score,
        rgb: t.rgb,
        tileSize: tileSize,
      };
    });
  }

  global.TextureCoordsCore = {
    ALGORITHMS: ALGORITHMS,
    ALGORITHM_META: ALGORITHM_META,
    FACES: FACES,
    NETHERRACK_FACE_ROTATIONS: NETHERRACK_FACE_ROTATIONS,
    coordSeedLegacy: coordSeedLegacy,
    coordSeedOffset32: coordSeedOffset32,
    sampleOffsetNibbles: sampleOffsetNibbles,
    nibbleToDisplacement: nibbleToDisplacement,
    sampleVanilla1: sampleVanilla1,
    sampleVanilla2: sampleVanilla2,
    sampleVanilla3: sampleVanilla3,
    sampleSodium1: sampleSodium1,
    sampleSodium2: sampleSodium2,
    getSampler: getSampler,
    sampleTexture: sampleTexture,
    visibleFourWay: visibleFourWay,
    rotateXZ: rotateXZ,
    rotateFaceY: rotateFaceY,
    acceptanceMask: acceptanceMask,
    rotateObservation: rotateObservation,
    compileDirection: compileDirection,
    popcount16: popcount16,
    reverse16: reverse16,
    nibbleMask: nibbleMask,
    nibblePrefixes: nibblePrefixes,
    computeEntropy: computeEntropy,
    serializeConfig: serializeConfig,
    computeHomography: computeHomography,
    applyHomography: applyHomography,
    warpCellTile: warpCellTile,
    rotateTileRGB: rotateTileRGB,
    matchTileRotation: matchTileRotation,
    detectGridRotations: detectGridRotations,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
