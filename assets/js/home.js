/*
 * home.js — Interactive Forge Command Center logic.
 * Zero innerHTML with dynamic data, zero persistent storage, zero external calls.
 */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }

  function copyText(text) {
    if (typeof AntigleForge !== 'undefined' && typeof AntigleForge.copyToClipboard === 'function') {
      AntigleForge.copyToClipboard(text);
    } else if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () {});
    }
  }

  /* -------------------------------------------- Live Workbench Mini-Widget */

  function initWorkbench() {
    var tabs = Array.prototype.slice.call(document.querySelectorAll('.hc-wb-tab'));
    var panels = Array.prototype.slice.call(document.querySelectorAll('.hc-wb-panel'));
    var footLink = $('hcWbFootLink');
    var footNote = $('hcWbFootNote');
    var meta = {
      nether: { href: './tools/nether-portal-calculator.html', label: 'Open full Portal Calc →', note: 'Bedrock & Java 8:1 ratio' },
      uuid: { href: './tools/uuid-generator.html', label: 'Open Bulk UUID Tool →', note: 'CSPRNG Web Crypto v4' },
      chunk: { href: './tools/coordinate-converter.html', label: 'Open Coords Converter →', note: '16×16 chunks & 32×32 regions' }
    };

    function activateTab(id) {
      tabs.forEach(function (t) {
        t.setAttribute('aria-selected', t.dataset.wbTab === id ? 'true' : 'false');
      });
      panels.forEach(function (p) {
        p.hidden = (p.dataset.wbPanel !== id);
      });
      if (meta[id] && footLink && footNote) {
        footLink.href = meta[id].href;
        footLink.textContent = meta[id].label;
        footNote.textContent = meta[id].note;
      }
    }

    tabs.forEach(function (t) {
      t.addEventListener('click', function () { activateTab(t.dataset.wbTab); });
    });

    // Tab 1: Live 8:1 Nether Portal Converter
    var owX = $('hcOwX'), owZ = $('hcOwZ');
    var nOut = $('hcNetherOut'), nSub = $('hcNetherSub');
    var copyNether = $('hcCopyNether');
    function updateNether() {
      if (!owX || !owZ || !nOut) return;
      var x = Math.trunc(Number(owX.value) || 0);
      var z = Math.trunc(Number(owZ.value) || 0);
      var nx = Math.floor(x / 8);
      var nz = Math.floor(z / 8);
      nOut.textContent = 'Nether: X ' + nx.toLocaleString() + ' · Z ' + nz.toLocaleString();
      if (nSub) {
        var dom = Math.max(Math.abs(x), Math.abs(z));
        nSub.textContent = dom >= 16777216
          ? 'Bedrock note: Overworld Stripe Lands range!'
          : 'Back to OW: ' + (nx * 8).toLocaleString() + ', ' + (nz * 8).toLocaleString();
      }
    }
    if (owX && owZ) {
      owX.addEventListener('input', updateNether);
      owZ.addEventListener('input', updateNether);
      updateNether();
    }
    if (copyNether) {
      copyNether.addEventListener('click', function () {
        var nx = Math.floor((Number(owX.value) || 0) / 8);
        var nz = Math.floor((Number(owZ.value) || 0) / 8);
        copyText('/tp @s ' + nx + ' 64 ' + nz);
      });
    }

    // Tab 2: Live CSPRNG UUID v4 Generator
    var uuidList = $('hcUuidList');
    var regenUuid = $('hcRegenUuid');
    function renderUuids() {
      if (!uuidList || typeof AntigleForge === 'undefined') return;
      while (uuidList.firstChild) uuidList.removeChild(uuidList.firstChild);
      for (var i = 0; i < 3; i++) {
        (function () {
          var val = AntigleForge.generateUUID();
          var row = document.createElement('div');
          row.className = 'hc-uuid-row';
          var span = document.createElement('span');
          span.textContent = val;
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'hc-mini-btn';
          btn.textContent = 'Copy';
          btn.addEventListener('click', function () { copyText(val); });
          row.appendChild(span);
          row.appendChild(btn);
          uuidList.appendChild(row);
        })();
      }
    }
    if (regenUuid) regenUuid.addEventListener('click', renderUuids);
    renderUuids();

    // Tab 3: Live Chunk & Region Coordinates
    var chX = $('hcChX'), chZ = $('hcChZ');
    var chOut = $('hcChunkOut'), chSub = $('hcChunkSub');
    var copyChunk = $('hcCopyChunk');
    function updateChunk() {
      if (!chX || !chZ || !chOut) return;
      var x = Math.floor(Number(chX.value) || 0);
      var z = Math.floor(Number(chZ.value) || 0);
      var cx = Math.floor(x / 16);
      var cz = Math.floor(z / 16);
      var rx = Math.floor(cx / 32);
      var rz = Math.floor(cz / 32);
      var lx = ((x % 16) + 16) % 16;
      var lz = ((z % 16) + 16) % 16;
      chOut.textContent = 'Chunk (' + cx + ', ' + cz + ') · Local (' + lx + ', ' + lz + ')';
      if (chSub) chSub.textContent = 'Region file: r.' + rx + '.' + rz + '.mca';
    }
    if (chX && chZ) {
      chX.addEventListener('input', updateChunk);
      chZ.addEventListener('input', updateChunk);
      updateChunk();
    }
    if (copyChunk) {
      copyChunk.addEventListener('click', function () {
        var cx = Math.floor((Number(chX.value) || 0) / 16);
        var cz = Math.floor((Number(chZ.value) || 0) / 16);
        copyText(cx + ' ' + cz);
      });
    }
  }

  /* -------------------------------------------- Instant Search & Vault Filter */

  function initVault() {
    var search = $('hcSearch');
    var grid = $('hcVaultGrid');
    var countEl = $('hcVaultCount');
    var emptyEl = $('hcVaultEmpty');
    var clearBtn = $('hcClearFilters');
    var catBtns = Array.prototype.slice.call(document.querySelectorAll('[data-vault-cat]'));
    var edBtns = Array.prototype.slice.call(document.querySelectorAll('[data-vault-ed]'));
    if (!grid) return;

    var cards = Array.prototype.slice.call(grid.querySelectorAll('.hc-vault-card'));
    var activeCat = 'all';
    var activeEd = 'all';

    function apply(scrollIfSearching) {
      var q = (search ? search.value : '').trim().toLowerCase();
      var terms = q ? q.split(/\s+/) : [];
      var shown = 0;

      cards.forEach(function (card) {
        var cat = (card.dataset.cat || '').toLowerCase();
        var ed = (card.dataset.ed || '').toLowerCase();
        var hay = (card.dataset.hay || card.textContent || '').toLowerCase();
        var okCat = activeCat === 'all' || cat === activeCat;
        var okEd = activeEd === 'all' || ed === activeEd || (activeEd === 'bedrock' && ed === 'both') || (activeEd === 'java' && ed === 'both');
        var okQ = terms.every(function (t) { return hay.indexOf(t) !== -1; });
        var vis = okCat && okEd && okQ;
        card.hidden = !vis;
        if (vis) shown += 1;
      });

      if (countEl) countEl.textContent = 'Showing ' + shown + ' of ' + cards.length;
      if (emptyEl) emptyEl.hidden = shown > 0;
      if (clearBtn) clearBtn.hidden = (activeCat === 'all' && activeEd === 'all' && !q);

      if (scrollIfSearching && q.length >= 2) {
        var vaultSec = $('vault');
        if (vaultSec && vaultSec.getBoundingClientRect().top > window.innerHeight * 0.72) {
          vaultSec.scrollIntoView({ behavior: document.body.classList.contains('performance-mode') ? 'auto' : 'smooth', block: 'start' });
        }
      }
    }

    catBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        activeCat = btn.dataset.vaultCat;
        catBtns.forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        apply(false);
      });
    });

    edBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        activeEd = btn.dataset.vaultEd;
        edBtns.forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        apply(false);
      });
    });

    if (search) {
      search.addEventListener('input', function () { apply(false); });
      search.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          var first = cards.find(function (c) { return !c.hidden; });
          if (search.value.trim() && first) {
            window.location.href = first.href;
          } else {
            var v = $('vault');
            if (v) v.scrollIntoView({ behavior: document.body.classList.contains('performance-mode') ? 'auto' : 'smooth' });
          }
        } else if (e.key === 'Escape') {
          search.value = '';
          apply(false);
          search.blur();
        }
      });
    }

    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        activeCat = 'all';
        activeEd = 'all';
        if (search) search.value = '';
        catBtns.forEach(function (b) { b.classList.toggle('is-active', b.dataset.vaultCat === 'all'); });
        edBtns.forEach(function (b) { b.classList.toggle('is-active', b.dataset.vaultEd === 'all'); });
        apply(false);
      });
    }

    // Global shortcut: Ctrl+K / Cmd+K or '/' focuses the instant launcher
    document.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName || '').toLowerCase();
      var typing = tag === 'input' || tag === 'textarea' || tag === 'select';
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') || (!typing && e.key === '/')) {
        if (!search) return;
        e.preventDefault();
        search.focus();
        search.select();
      }
    });

    apply(false);
  }

  function boot() {
    initWorkbench();
    initVault();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
