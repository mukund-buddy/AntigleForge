/* ========================================
   AntigleForge - Main JavaScript
   Core Functionality + Spring/Motion Animations (Performance-Mode aware)
   ======================================== */

const AntigleForge = (() => {
  let isInitialized = false;

  function reducedMotion() {
    return document.body.classList.contains('performance-mode') ||
      (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function init() {
    if (isInitialized) return;
    isInitialized = true;

    setupLazyLoading();
    setupScrollReveal();
    setupCardEffects();
    setupCountUp();
    setupHomeFilters();
    setupForgeSparks();
  }

  function setupLazyLoading() {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('loaded');
        }
      });
    }, { rootMargin: '50px', threshold: 0.1 });

    document.querySelectorAll('[data-tool]').forEach((tool) => observer.observe(tool));
  }

  function setupScrollReveal() {
    const revealElements = document.querySelectorAll('.reveal, .reveal-left, .reveal-right, .reveal-scale');
    if (revealElements.length === 0) return;

    if (reducedMotion() || typeof IntersectionObserver === 'undefined') {
      revealElements.forEach((el) => el.classList.add('revealed'));
      return;
    }

    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const observer = new IntersectionObserver((entries) => {
      let batchIdx = 0;
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.style.setProperty('--reveal-delay', `${Math.min(batchIdx * 45, 270)}ms`);
          batchIdx++;
          entry.target.classList.add('revealed');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.01, rootMargin: '0px 0px 40px 0px' });

    revealElements.forEach((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.top < vh + 40 && rect.bottom > -40) {
        el.classList.add('revealed');
      } else {
        observer.observe(el);
      }
    });
  }

  function setupCardEffects() {
    const finePointer = window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    if (!finePointer) return;

    const cards = document.querySelectorAll('.tool-card, .feature-card');
    cards.forEach((card) => {
      card.addEventListener('mousemove', (e) => {
        if (reducedMotion()) return;
        const rect = card.getBoundingClientRect();
        const x = ((e.clientX - rect.left) / rect.width) * 100;
        const y = ((e.clientY - rect.top) / rect.height) * 100;
        card.style.setProperty('--mouse-x', `${x}%`);
        card.style.setProperty('--mouse-y', `${y}%`);
        const tiltX = ((y - 50) / 50) * -2.8;
        const tiltY = ((x - 50) / 50) * 2.8;
        card.style.transform = `perspective(700px) rotateX(${tiltX.toFixed(2)}deg) rotateY(${tiltY.toFixed(2)}deg) translateY(-3px)`;
      });
      card.addEventListener('mouseleave', () => {
        card.style.transform = '';
      });
    });

    const heroVisual = document.getElementById('forgeHeroVisual');
    if (heroVisual) {
      heroVisual.addEventListener('mousemove', (e) => {
        if (reducedMotion()) return;
        const rect = heroVisual.getBoundingClientRect();
        const x = ((e.clientX - rect.left) / rect.width - 0.5) * 8;
        const y = ((e.clientY - rect.top) / rect.height - 0.5) * -8;
        heroVisual.style.animation = 'none';
        heroVisual.style.transform = `perspective(900px) rotateX(${y.toFixed(2)}deg) rotateY(${x.toFixed(2)}deg) scale(1.015)`;
      });
      heroVisual.addEventListener('mouseleave', () => {
        heroVisual.style.transform = '';
        if (!reducedMotion()) heroVisual.style.animation = '';
      });
    }
  }

  function setupForgeSparks() {
    const hero = document.querySelector('.forge-hero');
    if (!hero || reducedMotion()) return;

    const canvas = document.createElement('canvas');
    canvas.id = 'forgeSparkCanvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0;opacity:0.7;';
    hero.insertBefore(canvas, hero.firstChild);

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const count = window.innerWidth < 768 ? 14 : 26;
    let w = 0, h = 0, raf = 0, visible = true;

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      w = hero.clientWidth || window.innerWidth;
      h = hero.clientHeight || 520;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    const sparks = Array.from({ length: count }, (_, i) => ({
      x: Math.random() * 1400,
      y: Math.random() * 600,
      vx: (Math.random() - 0.5) * 0.25,
      vy: -(0.3 + Math.random() * 0.55),
      r: 1.1 + Math.random() * 2.1,
      a: 0.22 + Math.random() * 0.55,
      gold: i % 3 !== 0
    }));

    resize();
    window.addEventListener('resize', resize, { passive: true });

    const io = new IntersectionObserver((entries) => {
      visible = entries[0] ? entries[0].isIntersecting : true;
    }, { threshold: 0.01 });
    io.observe(hero);

    function frame() {
      if (!reducedMotion() && !document.hidden && visible && w > 0) {
        ctx.clearRect(0, 0, w, h);
        for (let i = 0; i < sparks.length; i++) {
          const s = sparks[i];
          s.x += s.vx;
          s.y += s.vy;
          if (s.y < -10) { s.y = h + 8; s.x = Math.random() * w; }
          if (s.x < 0) s.x = w;
          if (s.x > w) s.x = 0;
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
          ctx.fillStyle = s.gold ? `rgba(232,179,45,${s.a})` : `rgba(211,36,27,${s.a})`;
          ctx.fill();
        }
      }
      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);
    window.addEventListener('pagehide', () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      io.disconnect();
    }, { once: true });
  }

  function setupCountUp() {
    const nums = document.querySelectorAll('[data-count-to]');
    if (!nums.length) return;
    if (reducedMotion()) {
      nums.forEach((el) => { el.textContent = el.dataset.countTo + (el.dataset.countSuffix || ''); });
      return;
    }
    const obs = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        const target = parseInt(el.dataset.countTo, 10) || 0;
        const suffix = el.dataset.countSuffix || '';
        const start = performance.now();
        const dur = 650;
        function tick(now) {
          const t = Math.min(1, (now - start) / dur);
          const eased = 1 - Math.pow(1 - t, 3);
          el.textContent = Math.round(target * eased) + suffix;
          if (t < 1) requestAnimationFrame(tick);
        }
        requestAnimationFrame(tick);
        obs.unobserve(el);
      });
    }, { threshold: 0.2 });
    nums.forEach((el) => obs.observe(el));
  }

  function setupHomeFilters() {
    const grid = document.getElementById('toolsGrid');
    const search = document.getElementById('heroToolSearch');
    const catBtns = document.querySelectorAll('.forge-cat-btn[data-cat]');
    if (!grid) return;

    const cards = Array.from(grid.querySelectorAll('.tool-card'));
    let activeCat = 'all';

    function apply() {
      const q = (search ? search.value : '').trim().toLowerCase();
      cards.forEach((card) => {
        const cat = (card.dataset.cat || 'all').toLowerCase();
        const text = (card.textContent || '').toLowerCase();
        const okCat = activeCat === 'all' || cat === activeCat;
        const okQ = !q || text.includes(q);
        card.style.display = (okCat && okQ) ? '' : 'none';
      });
    }

    catBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        activeCat = (btn.dataset.cat || 'all').toLowerCase();
        catBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
        apply();
      });
    });

    if (search) {
      search.addEventListener('input', apply);
    }
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('Copied to clipboard!');
      return true;
    } catch (err) {
      const textArea = document.createElement('textarea');
      textArea.value = text;
      textArea.style.position = 'fixed';
      textArea.style.left = '-999999px';
      document.body.appendChild(textArea);
      textArea.select();
      try {
        document.execCommand('copy');
        showToast('Copied to clipboard!');
        return true;
      } catch (e) {
        showToast('Failed to copy', true);
        return false;
      } finally {
        document.body.removeChild(textArea);
      }
    }
  }

  function showToast(message, isError = false) {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.className = `toast ${isError ? 'toast-error' : 'toast-success'}`;
    toast.textContent = message;
    toast.style.cssText = `
      position: fixed;
      bottom: 20px;
      left: 50%;
      transform: translateX(-50%);
      padding: 12px 24px;
      background: ${isError ? '#ef4444' : '#22c55e'};
      color: white;
      border-radius: 8px;
      font-size: 0.875rem;
      font-weight: 500;
      z-index: 1000;
      animation: toastIn 0.3s ease;
    `;
    document.body.appendChild(toast);
    setTimeout(() => {
      toast.style.animation = 'toastOut 0.3s ease';
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  function generateUUID() {
    if (window.crypto && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    if (window.crypto && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      crypto.getRandomValues(bytes);
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
    throw new Error('Secure random generator (Web Crypto API) is unavailable in this browser.');
  }

  function debounce(func, wait) {
    let timeout;
    return function executedFunction(...args) {
      clearTimeout(timeout);
      timeout = setTimeout(() => func(...args), wait);
    };
  }

  function throttle(func, limit) {
    let inThrottle;
    return function executedFunction(...args) {
      if (!inThrottle) {
        func(...args);
        inThrottle = true;
        setTimeout(() => inThrottle = false, limit);
      }
    };
  }

  return { init, copyToClipboard, showToast, generateUUID, debounce, throttle };
})();

const toastStyles = document.createElement('style');
toastStyles.textContent = `
  @keyframes toastIn { from { opacity: 0; transform: translateX(-50%) translateY(20px); } to { opacity: 1; transform: translateX(-50%) translateY(0); } }
  @keyframes toastOut { from { opacity: 1; transform: translateX(-50%) translateY(0); } to { opacity: 0; transform: translateX(-50%) translateY(20px); } }
`;
document.head.appendChild(toastStyles);

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => AntigleForge.init());
} else {
  AntigleForge.init();
}
