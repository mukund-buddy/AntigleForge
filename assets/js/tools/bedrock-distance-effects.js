/* AntigleForge — Bedrock Float32 Precision & Distance Effects Calculator */
(function () {
  'use strict';

  var MILESTONES = [
    { pow: 10, coord: 1024, effect: 'Negligible (< 0.002 px); completely normal gameplay' },
    { pow: 13, coord: 8192, effect: 'Tiny invisible float rounding (~0.016 px)' },
    { pow: 16, coord: 65536, effect: 'Minor jitter begins; sneaking/ladder quirkiness possible' },
    { pow: 17, coord: 131072, effect: 'Subtle camera shake and particle offset' },
    { pow: 18, coord: 262144, effect: 'Noticeable hand/entity jitter; 1/2 texture pixel step' },
    { pow: 19, coord: 524288, effect: '1 full texture pixel snap (1/16 block); falling-through bugs start' },
    { pow: 20, coord: 1048576, effect: 'Major Effects: 1/8-block snapping, model distortion & strong jitter' },
    { pow: 21, coord: 2097152, effect: 'Quarter-block snapping; severe distortion on small blocks' },
    { pow: 22, coord: 4194304, effect: 'Half-block snapping; extreme vertex warping & floaty physics' },
    { pow: 23, coord: 8388608, effect: '1.0-block step! Hitboxes collapse/miss blocks; near-constant falling' },
    { pow: 24, coord: 16777216, effect: 'STRIPE LANDS: 2.0-block step! Alternating rendered bands & gaps' },
    { pow: 25, coord: 33554432, effect: 'SLICE LANDS: 4.0-block step! Horizontal rendering breaks down' },
  ];

  var canvas = document.getElementById('bdeCanvas');
  var ctx = canvas.getContext('2d');
  var elX = document.getElementById('bdeX');
  var elZ = document.getElementById('bdeZ');
  var elY = document.getElementById('bdeY');
  var elSlider = document.getElementById('bdeSlider');
  var elNetherX = document.getElementById('bdeNetherX');
  var elNetherZ = document.getElementById('bdeNetherZ');
  var elNetherMeta = document.getElementById('bdeNetherMeta');
  var syncingNether = false;

  function el(id) { return document.getElementById(id); }

  function float32Ulp(val) {
    var a = Math.abs(val);
    if (a === 0) return Math.pow(2, -149);
    var exp = Math.floor(Math.log2(a));
    return Math.pow(2, exp - 23);
  }

  function float64Ulp(val) {
    var a = Math.abs(val);
    if (a === 0) return Number.MIN_VALUE;
    var exp = Math.floor(Math.log2(a));
    return Math.pow(2, exp - 52);
  }

  function formatStep(u) {
    if (u >= 1) return u.toFixed(u % 1 === 0 ? 1 : 2) + ' blocks';
    if (u >= 0.001) return u.toFixed(4).replace(/\.?0+$/, '') + ' blocks';
    return u.toExponential(2) + ' blocks';
  }

  function formatFrac(u) {
    if (u >= 1) return u.toFixed(0) + '× full block';
    var inv = Math.round(1 / u);
    if (inv <= 1048576) return '1/' + inv.toLocaleString() + ' block';
    return u.toExponential(2) + ' block';
  }

  function getTier(dom) {
    if (dom >= 33554432) return { cls: 'broken', title: 'Slice Lands (Game-Breaking)', desc: 'Step size is ≥ 4 blocks — terrain rendering fails into sparse horizontal slices.' };
    if (dom >= 16777216) return { cls: 'broken', title: 'Stripe Lands (Game-Breaking)', desc: 'Step size is 2+ blocks — odd integers vanish, creating parallel stripes & void gaps.' };
    if (dom >= 8388608) return { cls: 'broken', title: '1-Block Gap (23-Bit Limit)', desc: 'Float32 step hits 1 full block; 0.6-wide player hitboxes fail to rest reliably on blocks.' };
    if (dom >= 1048576) return { cls: 'major', title: 'Major Effects', desc: 'Visible entity snapping, texture/model distortion, and severe jitter.' };
    if (dom >= 65536) return { cls: 'minor', title: 'Minor Effects', desc: 'Subtle camera/entity jitter begins; increases sharply past 524,288 (1 texture pixel).' };
    return { cls: 'safe', title: 'Normal / Safe Zone', desc: 'Float32 precision is finer than 1/128 block — indistinguishable from exact coordinates.' };
  }

  function drawViz(dom, rawX, ulp) {
    var rect = canvas.getBoundingClientRect();
    var w = Math.max(320, Math.round(rect.width || 840));
    var h = 220;
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }

    ctx.fillStyle = '#120b09';
    ctx.fillRect(0, 0, w, h);

    // Show a window of blocks around rawX (wider at Stripe/Slice Lands so bands are obvious)
    var spanBlocks = ulp >= 2 ? Math.min(24, ulp * 8) : (ulp >= 0.5 ? 6 : 4);
    var padX = 28;
    var plotW = w - padX * 2;
    var pxPerBlock = plotW / spanBlocks;
    var startBlock = Math.floor(rawX) - Math.floor(spanBlocks / 2) + 0.5;
    var groundY = 128;

    // Draw world blocks (alternating solid/missing stripes when ulp >= 2!)
    var b0 = Math.floor(startBlock) - 1;
    var b1 = Math.ceil(startBlock + spanBlocks) + 1;
    for (var b = b0; b <= b1; b++) {
      var bx = padX + (b - startBlock) * pxPerBlock;
      var snapped = Math.fround(b);
      var missingStripe = ulp >= 2 && snapped !== b;
      if (missingStripe) {
        ctx.fillStyle = 'rgba(166, 20, 14, 0.16)';
        ctx.fillRect(bx, groundY, pxPerBlock, 52);
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.45)';
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(bx + 1, groundY + 1, pxPerBlock - 2, 50);
        ctx.setLineDash([]);
      } else {
        ctx.fillStyle = (b & 1) === 0 ? '#4d3726' : '#5e432e';
        ctx.fillRect(bx, groundY, pxPerBlock, 52);
        ctx.fillStyle = '#4f7d33';
        ctx.fillRect(bx, groundY, pxPerBlock, 10);
        ctx.strokeStyle = 'rgba(255, 248, 235, 0.18)';
        ctx.strokeRect(bx, groundY, pxPerBlock, 52);
      }
      if (spanBlocks <= 12 || b % 2 === 0) {
        ctx.fillStyle = 'rgba(255, 248, 235, 0.72)';
        ctx.font = '10px monospace';
        ctx.textAlign = 'center';
        var label = b >= 1e6 ? (b === Math.floor(rawX) ? b.toLocaleString() : (b - Math.floor(rawX) >= 0 ? '+' : '') + (b - Math.floor(rawX))) : String(b);
        ctx.fillText(label, bx + pxPerBlock / 2, groundY + 68);
      }
    }

    // Draw float32 snap tick lines across plot
    var stepPx = ulp * pxPerBlock;
    ctx.strokeStyle = 'rgba(232, 179, 45, 0.52)';
    ctx.lineWidth = ulp >= 0.5 ? 2 : 1;
    if (stepPx >= 3) {
      var firstTick = Math.ceil(startBlock / ulp) * ulp;
      for (var t = firstTick; t <= startBlock + spanBlocks; t += ulp) {
        var tx = padX + (t - startBlock) * pxPerBlock;
        ctx.beginPath();
        ctx.moveTo(tx, 34);
        ctx.lineTo(tx, groundY);
        ctx.stroke();
      }
    } else {
      ctx.fillStyle = 'rgba(232, 179, 45, 0.12)';
      ctx.fillRect(padX, 34, plotW, groundY - 34);
      ctx.fillStyle = '#fde68a';
      ctx.font = '11px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('Float32 grid lines are finer than 3 px here (smooth movement)', w / 2, 54);
    }

    // Draw exact ideal player (dashed white) vs snapped float32 player hitbox (gold)
    var idealX = rawX;
    var leftSnap = Math.fround(idealX - 0.3);
    var rightSnap = Math.fround(idealX + 0.3);
    var sxL = padX + (leftSnap - startBlock) * pxPerBlock;
    var sxR = padX + (rightSnap - startBlock) * pxPerBlock;
    var ixL = padX + (idealX - 0.3 - startBlock) * pxPerBlock;
    var ixW = 0.6 * pxPerBlock;

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.strokeRect(ixL, groundY - 66, ixW, 64);
    ctx.setLineDash([]);

    if (rightSnap <= leftSnap) {
      ctx.strokeStyle = '#fb7185';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(sxL, groundY - 68);
      ctx.lineTo(sxL, groundY);
      ctx.stroke();
      ctx.fillStyle = '#fda4af';
      ctx.font = 'bold 11px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('HITBOX COLLAPSED (0.0m)!', sxL, groundY - 76);
    } else {
      ctx.fillStyle = 'rgba(232, 179, 45, 0.42)';
      ctx.strokeStyle = '#e8b32d';
      ctx.lineWidth = 2;
      ctx.fillRect(sxL, groundY - 66, sxR - sxL, 64);
      ctx.strokeRect(sxL, groundY - 66, sxR - sxL, 64);
      ctx.fillStyle = '#fde68a';
      ctx.font = 'bold 11px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('Snapped width: ' + (rightSnap - leftSnap).toFixed(3).replace(/\.?0+$/, '') + 'm', (sxL + sxR) / 2, groundY - 76);
    }

    el('bdeHudLeft').textContent = ulp >= 2 ? 'Red dashed bands = unrepresentable odd coordinates (Stripe/Slice Lands)' : ('Window: ' + spanBlocks + ' blocks · Gold lines = representable float32 X positions');
    el('bdeHudRight').textContent = 'White dashed = ideal 0.6m hitbox · Gold = Bedrock snapped';
  }

  function renderTable(dom) {
    var tbody = el('bdeTableBody');
    tbody.innerHTML = '';
    var activePow = -1;
    for (var i = 0; i < MILESTONES.length; i++) {
      if (dom >= MILESTONES[i].coord) activePow = MILESTONES[i].pow;
    }
    MILESTONES.forEach(function (m) {
      var u = Math.pow(2, m.pow - 23);
      var tr = document.createElement('tr');
      if (m.pow === activePow) tr.className = 'current-tier';
      var cells = [
        '±' + m.coord.toLocaleString() + ' (2^' + m.pow + ')',
        formatStep(u) + ' (' + formatFrac(u) + ')',
        (u * 16 >= 1 ? (u * 16).toFixed(u * 16 >= 10 ? 0 : 1) : (u * 16).toFixed(3)) + ' px',
        m.effect,
      ];
      cells.forEach(function (txt) {
        var td = document.createElement('td');
        td.textContent = txt;
        tr.appendChild(td);
      });
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', function () {
        elX.value = String(m.coord);
        elZ.value = '0';
        syncSliderFromX();
        update();
      });
      tbody.appendChild(tr);
    });
  }

  function syncSliderFromX() {
    var a = Math.abs(Number(elX.value) || 0);
    elSlider.value = a <= 1 ? '0' : String(Math.min(25.5, Math.log2(a)));
    el('bdeSliderLabel').textContent = Math.round(Number(elX.value) || 0).toLocaleString();
  }

  function update() {
    var x = Number(elX.value) || 0;
    var z = Number(elZ.value) || 0;
    var dom = Math.max(Math.abs(x), Math.abs(z));
    var ulp32 = float32Ulp(dom);
    var ulp64 = float64Ulp(dom);
    var tier = getTier(dom);

    var tb = el('bdeTierBox');
    tb.className = 'bde-tier ' + tier.cls;
    el('bdeTierTitle').textContent = tier.title;
    el('bdeTierDesc').textContent = tier.desc;
    el('bdeDominantAxis').textContent = 'Max |X, Z| = ' + Math.round(dom).toLocaleString();

    el('bdeUlp').textContent = dom === 0 ? 'Exact (0)' : formatStep(ulp32);
    el('bdeUlpFrac').textContent = dom === 0 ? 'No rounding at origin' : (formatFrac(ulp32) + ' · ' + (ulp32 * 16 >= 0.01 ? (ulp32 * 16).toFixed(2) : (ulp32 * 16).toExponential(1)) + ' px');

    var hbL = Math.fround(dom - 0.3);
    var hbR = Math.fround(dom + 0.3);
    var hbW = hbR - hbL;
    el('bdeHitbox').textContent = hbW.toFixed(4).replace(/\.?0+$/, '') + ' blocks';
    el('bdeHitboxNote').textContent = hbW === 0 ? 'COLLAPSED TO ZERO (fall-through!)' : (hbW > 0.75 ? 'Stretched by float32 rounding' : 'Near normal 0.600 width');

    var fx = Math.fround(x);
    var nextStep = float32Ulp(Math.abs(x) || 1);
    var prevStep = Math.abs(x) > 0 && (Math.abs(x) & (Math.abs(x) - 1)) === 0 ? nextStep / 2 : nextStep;
    el('bdeNextX').textContent = Math.fround(fx + nextStep).toLocaleString();
    el('bdePrevX').textContent = 'Prev: ' + Math.fround(fx - prevStep).toLocaleString();

    el('bdeJavaUlp').textContent = dom === 0 ? 'Exact (0)' : (ulp64 < 0.001 ? ulp64.toExponential(2) + ' m' : ulp64.toFixed(6) + ' m');
    var ratio = dom === 0 ? 1 : Math.round(ulp32 / ulp64);
    el('bdeRatio').textContent = dom === 0 ? 'Identical at (0, 0)' : ('Bedrock is ' + ratio.toLocaleString() + '× coarser');

    el('bdeSliderLabel').textContent = Math.round(x).toLocaleString();
    if (elNetherX && elNetherZ && !syncingNether) {
      var nx = Math.floor(x / 8);
      var nz = Math.floor(z / 8);
      elNetherX.value = String(nx);
      elNetherZ.value = String(nz);
    }
    if (elNetherMeta) {
      var curNx = Math.floor(x / 8);
      var curNz = Math.floor(z / 8);
      var nDom = Math.max(Math.abs(curNx), Math.abs(curNz));
      var nTier = getTier(nDom);
      var nUlp = float32Ulp(nDom);
      elNetherMeta.textContent =
        'Overworld (' + Math.round(x).toLocaleString() + ', ' + Math.round(z).toLocaleString() + ') ↔ ' +
        'Nether (' + curNx.toLocaleString() + ', ' + curNz.toLocaleString() + ') · ' +
        'At Nether coords: ' + nTier.title + ' (ULP ' + (nDom === 0 ? '0' : formatStep(nUlp)) + '). ' +
        'Reach Overworld Stripe Lands (±16,777,216) via Nether ±2,097,152.';
    }
    document.querySelectorAll('#bdePresets .bde-preset').forEach(function (b) {
      b.classList.toggle('active', Number(b.dataset.x) === Math.round(Math.abs(x)) && Math.round(z) === 0);
    });

    drawViz(dom, dom, ulp32);
    renderTable(dom);
  }

  elX.addEventListener('input', function () { syncSliderFromX(); update(); });
  elZ.addEventListener('input', update);
  if (elNetherX && elNetherZ) {
    function fromNether() {
      syncingNether = true;
      var nx = Math.trunc(Number(elNetherX.value) || 0);
      var nz = Math.trunc(Number(elNetherZ.value) || 0);
      elX.value = String(nx * 8);
      elZ.value = String(nz * 8);
      syncSliderFromX();
      update();
      syncingNether = false;
    }
    elNetherX.addEventListener('input', fromNether);
    elNetherZ.addEventListener('input', fromNether);
    var jumpBtn = el('bdeJumpNether');
    if (jumpBtn) {
      jumpBtn.addEventListener('click', function () {
        var nx = Math.trunc(Number(elNetherX.value) || 0);
        var nz = Math.trunc(Number(elNetherZ.value) || 0);
        elX.value = String(nx);
        elZ.value = String(nz);
        syncSliderFromX();
        update();
      });
    }
    var copyNBtn = el('bdeCopyNetherTp');
    if (copyNBtn) {
      copyNBtn.addEventListener('click', function () {
        var nx = Math.floor((Number(elX.value) || 0) / 8);
        var nz = Math.floor((Number(elZ.value) || 0) / 8);
        var y = Math.min(120, Math.max(5, Math.trunc(Number(elY.value) || 64)));
        copy('/tp @s ' + nx + ' ' + y + ' ' + nz);
      });
    }
  }
  elSlider.addEventListener('input', function () {
    var v = Number(elSlider.value);
    elX.value = v <= 0.05 ? '0' : String(Math.round(Math.pow(2, v)));
    elZ.value = '0';
    update();
  });
  document.querySelectorAll('#bdePresets .bde-preset').forEach(function (b) {
    b.addEventListener('click', function () {
      elX.value = b.dataset.x;
      elZ.value = '0';
      syncSliderFromX();
      update();
    });
  });

  function copy(text) {
    if (window.AntigleForge && AntigleForge.copyToClipboard) AntigleForge.copyToClipboard(text);
    else if (navigator.clipboard) navigator.clipboard.writeText(text).catch(function () {});
  }
  el('bdeCopyTp').addEventListener('click', function () {
    copy('/tp @s ' + Math.trunc(Number(elX.value) || 0) + ' ' + Math.trunc(Number(elY.value) || 100) + ' ' + Math.trunc(Number(elZ.value) || 0));
  });
  el('bdeCopySummary').addEventListener('click', function () {
    var x = Math.trunc(Number(elX.value) || 0), z = Math.trunc(Number(elZ.value) || 0);
    var dom = Math.max(Math.abs(x), Math.abs(z));
    var u = float32Ulp(dom);
    copy('Bedrock Distance Report at (' + x + ', ' + z + ')\nTier: ' + getTier(dom).title + '\nFloat32 ULP: ' + formatStep(u) + ' (' + formatFrac(u) + ')\nJava Float64 ULP: ' + float64Ulp(dom).toExponential(2) + ' m');
  });

  window.addEventListener('resize', update);
  syncSliderFromX();
  update();
})();
