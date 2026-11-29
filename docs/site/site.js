// Deskhand site: small, dependency-free interactions. Everything here is an
// enhancement: the page is complete without it. Each init* function is a no-op
// when its elements are missing, and the bootstrap at the bottom runs them all.

const safeStorage = {
  get(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  },
  set(key, value) {
    try { window.localStorage.setItem(key, value); } catch (e) { /* storage blocked */ }
  },
};

const reducedMotion = () =>
  !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

// ---- copy buttons ----

let copyStatusEl = null;
function announce(message) {
  if (!copyStatusEl) {
    copyStatusEl = document.createElement('div');
    copyStatusEl.setAttribute('role', 'status');
    copyStatusEl.setAttribute('aria-live', 'polite');
    copyStatusEl.style.cssText =
      'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0';
    document.body.appendChild(copyStatusEl);
  }
  copyStatusEl.textContent = '';
  // A change after the empty string makes screen readers repeat identical messages.
  window.setTimeout(() => { copyStatusEl.textContent = message; }, 30);
}

function legacyCopy(text) {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.appendChild(area);
  const active = document.activeElement;
  let ok = false;
  try {
    area.select();
    area.setSelectionRange(0, text.length);
    ok = !!document.execCommand && document.execCommand('copy');
  } catch (e) {
    ok = false;
  }
  area.remove();
  if (active && typeof active.focus === 'function') active.focus({ preventScroll: true });
  return ok;
}

function copyText(text) {
  const viaClipboard = navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext;
  if (viaClipboard) {
    return navigator.clipboard.writeText(text).then(() => true, () => legacyCopy(text));
  }
  return Promise.resolve(legacyCopy(text));
}

function initCopyButtons(root) {
  root.querySelectorAll('[data-copy]').forEach((button) => {
    const original = button.textContent;
    let timer = 0;
    button.addEventListener('click', () => {
      let target = null;
      try { target = root.querySelector(button.getAttribute('data-copy')); } catch (e) { /* bad selector */ }
      const text = target ? target.textContent.replace(/\s+$/, '') : '';
      const done = (ok) => {
        const label = ok ? 'Copied' : 'Copy failed';
        button.textContent = label;
        announce(label);
        window.clearTimeout(timer);
        timer = window.setTimeout(() => { button.textContent = original; }, 1500);
      };
      if (!text) { done(false); return; }
      copyText(text).then(done, () => done(false));
    });
  });
}

// ---- install tabs (ARIA tabs pattern) ----

function initTabs(root) {
  const tabs = Array.from(root.querySelectorAll('#install-tabs [role="tab"]'));
  if (!tabs.length) return;
  const panelOf = (tab) => root.querySelector('#' + tab.getAttribute('aria-controls'));

  function select(tab, focus) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      const panel = panelOf(t);
      if (panel) panel.hidden = !on;
    });
    if (focus) tab.focus();
  }

  const saved = safeStorage.get('deskhand-tab');
  const initial = tabs.find((t) => t.id === saved) || tabs.find((t) => t.getAttribute('aria-selected') === 'true') || tabs[0];
  select(initial, false);

  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => {
      select(tab, false);
      safeStorage.set('deskhand-tab', tab.id);
    });
    tab.addEventListener('keydown', (event) => {
      const last = tabs.length - 1;
      let next = -1;
      if (event.key === 'ArrowRight') next = i === last ? 0 : i + 1;
      else if (event.key === 'ArrowLeft') next = i === 0 ? last : i - 1;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = last;
      if (next < 0) return;
      event.preventDefault();
      select(tabs[next], true);
      safeStorage.set('deskhand-tab', tabs[next].id);
    });
  });
}

// ---- tool filter ----

function initToolFilter(root) {
  const filter = root.querySelector('#tool-filter');
  const grid = root.querySelector('#tool-grid');
  if (!filter || !grid) return;
  const buttons = Array.from(filter.querySelectorAll('button[data-area]'));
  const chips = Array.from(grid.querySelectorAll('.chip'));
  buttons.forEach((button) => {
    button.addEventListener('click', () => {
      const area = button.getAttribute('data-area');
      buttons.forEach((b) => b.setAttribute('aria-pressed', b === button ? 'true' : 'false'));
      chips.forEach((chip) => { chip.hidden = area !== 'All' && chip.getAttribute('data-area') !== area; });
    });
  });
}

// ---- theme ----

function initTheme(root) {
  const toggle = root.ownerDocument.getElementById('theme-toggle');
  if (!toggle) return;
  const query = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  const effective = () => {
    const set = root.getAttribute('data-theme');
    if (set === 'light' || set === 'dark') return set;
    return query && query.matches ? 'dark' : 'light';
  };
  // aria-pressed means "dark theme is on"; the label stays constant.
  const sync = () => {
    toggle.setAttribute('aria-pressed', effective() === 'dark' ? 'true' : 'false');
  };
  toggle.addEventListener('click', () => {
    const next = effective() === 'dark' ? 'light' : 'dark';
    root.setAttribute('data-theme', next);
    safeStorage.set('deskhand-theme', next);
    sync();
  });
  if (query) {
    if (query.addEventListener) query.addEventListener('change', sync);
    else if (query.addListener) query.addListener(sync);
  }
  sync();
}

// ---- scroll reveals ----
// CSS hides .reveal only under html.reveal-ready. That class is added here, after
// everything already in or above the viewport has been marked visible, so a page
// whose script never runs (or throws earlier) is never blank.

function initReveals(root) {
  const items = Array.from(root.querySelectorAll('.reveal'));
  if (!items.length) return;
  if (reducedMotion() || !('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('is-visible'));
    return;
  }
  const limit = window.innerHeight || document.documentElement.clientHeight;
  const waiting = [];
  items.forEach((el) => {
    if (el.getBoundingClientRect().top <= limit) el.classList.add('is-visible');
    else waiting.push(el);
  });
  document.documentElement.classList.add('reveal-ready');
  if (!waiting.length) return;
  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      entry.target.classList.add('is-visible');
      observer.unobserve(entry.target);
    });
  }, { rootMargin: '0px 0px -8% 0px' });
  waiting.forEach((el) => observer.observe(el));
}

// ---- counters ----

function initCounters(root) {
  const counters = Array.from(root.querySelectorAll('[data-count]'));
  if (!counters.length || reducedMotion() || !('IntersectionObserver' in window) || !window.requestAnimationFrame) return;
  const DURATION = 900;

  function run(el) {
    const finalText = el.textContent;
    const value = parseFloat(el.getAttribute('data-count'));
    const dot = finalText.indexOf('.');
    const decimals = dot < 0 ? 0 : finalText.length - dot - 1;
    if (!isFinite(value)) return;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      el.textContent = finalText;
    };
    // rAF stops in background tabs; the timer guarantees the exact final text.
    window.setTimeout(finish, DURATION + 250);
    const start = performance.now();
    const frame = (now) => {
      if (finished) return;
      const t = Math.min((now - start) / DURATION, 1);
      if (t >= 1) { finish(); return; }
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = (value * eased).toFixed(decimals);
      window.requestAnimationFrame(frame);
    };
    el.textContent = (0).toFixed(decimals);
    window.requestAnimationFrame(frame);
  }

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      run(entry.target);
    });
  }, { threshold: 0.4 });
  counters.forEach((el) => observer.observe(el));
}

// ---- bootstrap ----
// Later tasks add their own init* functions above and one call each below.

function init() {
  const root = document.documentElement;
  const steps = [initTheme, initCopyButtons, initTabs, initToolFilter, initReveals, initCounters];
  steps.forEach((step) => {
    try { step(step === initTheme ? root : document); } catch (e) { /* one feature failing must not stop the rest */ }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
