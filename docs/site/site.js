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

// ---- tabs (ARIA tabs pattern) ----
// The static HTML is plain buttons and stacked panels, each with its own heading,
// so it is honest without script (CSS keeps the inert buttons out of sight until
// the widget is enhanced). This adds the tab semantics, shows one panel at a time
// and lets CSS hide the panel headings (the buttons name the panels then).
// Used by the install tabs (#install-tabs) and the feature explorer (#feature-tabs).

function setupTabs(root, container, storageKey) {
  const list = container && container.querySelector('.tab-list');
  if (!container || !list) return;
  const tabs = Array.from(list.querySelectorAll('button[data-panel]'));
  const panelOf = (tab) => root.getElementById(tab.getAttribute('data-panel'));
  if (!tabs.length || tabs.some((t) => !panelOf(t))) return;
  const vertical = list.getAttribute('data-orientation') === 'vertical';

  list.setAttribute('role', 'tablist');
  const label = list.getAttribute('data-label');
  if (label) list.setAttribute('aria-label', label);
  if (vertical) list.setAttribute('aria-orientation', 'vertical');
  tabs.forEach((tab) => {
    const panel = panelOf(tab);
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    panel.tabIndex = 0;
  });

  function select(tab, focus) {
    tabs.forEach((t) => {
      const on = t === tab;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      panelOf(t).hidden = !on;
    });
    if (focus) tab.focus();
  }
  const remember = (tab) => { if (storageKey) safeStorage.set(storageKey, tab.id); };

  const saved = storageKey ? safeStorage.get(storageKey) : null;
  select(tabs.find((t) => t.id === saved) || tabs[0], false);
  container.classList.add('is-enhanced');

  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => {
      select(tab, false);
      remember(tab);
    });
    tab.addEventListener('keydown', (event) => {
      const last = tabs.length - 1;
      const forward = vertical ? ['ArrowDown', 'ArrowRight'] : ['ArrowRight'];
      const back = vertical ? ['ArrowUp', 'ArrowLeft'] : ['ArrowLeft'];
      let next = -1;
      if (forward.includes(event.key)) next = i === last ? 0 : i + 1;
      else if (back.includes(event.key)) next = i === 0 ? last : i - 1;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = last;
      if (next < 0) return;
      event.preventDefault();
      select(tabs[next], true);
      remember(tabs[next]);
    });
  });
}

function initTabs(root) {
  setupTabs(root, root.querySelector('#install-tabs'), 'deskhand-tab');
}

function initFeatureTabs(root) {
  setupTabs(root, root.querySelector('#feature-tabs'), null);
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
// CSS hides .reveal only under html.reveal-ready. That class is added here, last:
// after everything already in or above the viewport has been marked visible and the
// observer is watching the rest. If anything throws, every reveal is shown and the
// class is removed, so the page is never left blank.

function initReveals(root) {
  const items = Array.from(root.querySelectorAll('.reveal'));
  if (!items.length) return;
  if (reducedMotion() || !('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('is-visible'));
    return;
  }
  const html = root.documentElement;
  let observer = null;
  try {
    const limit = window.innerHeight || html.clientHeight;
    const waiting = [];
    items.forEach((el) => {
      if (el.getBoundingClientRect().top <= limit) el.classList.add('is-visible');
      else waiting.push(el);
    });
    if (waiting.length) {
      observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        });
      }, { rootMargin: '0px 0px -8% 0px' });
      waiting.forEach((el) => observer.observe(el));
    }
    html.classList.add('reveal-ready');
  } catch (e) {
    if (observer) observer.disconnect();
    html.classList.remove('reveal-ready');
    items.forEach((el) => el.classList.add('is-visible'));
  }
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
      const t = Math.max(0, Math.min((now - start) / DURATION, 1));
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

// ---- shared motion helpers ----

const motionQuery = () => (window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null);
const onQueryChange = (query, fn) => {
  if (!query) return;
  if (query.addEventListener) query.addEventListener('change', fn);
  else if (query.addListener) query.addListener(fn);
};

// ---- terminal: replay the tool calls once ----
// The static lines stay in the HTML. When the terminal first scrolls into view
// they are cleared and replayed: prompt lines typed, results printed after a
// beat. The original markup is always put back at the end, or on any error.

function initTerminal(root) {
  const term = root.querySelector('#terminal');
  if (!term) return;
  const query = motionQuery();
  const reduce = () => !!(query && query.matches);
  if (reduce() || !('IntersectionObserver' in window)) return;
  const original = Array.from(term.childNodes, (n) => n.cloneNode(true));
  const lines = Array.from(term.querySelectorAll('.line'));
  if (!lines.length) return;

  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  async function replay() {
    term.style.minHeight = term.offsetHeight + 'px'; // no layout shift while it fills
    const caret = document.createElement('span');
    caret.className = 'term-caret';
    term.textContent = '';
    try {
      for (let i = 0; i < lines.length; i += 1) {
        if (reduce()) break;
        const src = lines[i];
        if (i > 0) term.appendChild(document.createTextNode('\n'));
        const line = src.cloneNode(false);
        term.appendChild(line);
        const prompt = src.querySelector('.prompt');
        if (prompt) {
          line.appendChild(prompt.cloneNode(true));
          const text = document.createTextNode('');
          line.appendChild(text);
          line.appendChild(caret);
          await sleep(420);
          for (const ch of src.textContent.slice(prompt.textContent.length)) {
            if (reduce()) break;
            text.nodeValue += ch;
            await sleep(40 + Math.random() * 45);
          }
          await sleep(380);
        } else {
          line.appendChild(caret);
          await sleep(src.classList.contains('dim') ? 200 : 520);
          line.insertBefore(document.createTextNode(src.textContent), caret);
          await sleep(500);
        }
      }
    } finally {
      term.textContent = '';
      original.forEach((n) => term.appendChild(n));
      term.style.removeProperty('min-height');
    }
  }

  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    observer.disconnect();
    replay().catch(() => { /* finally already restored the full text */ });
  }, { threshold: 0.5 });
  observer.observe(term);
}

// ---- print ----
// Closed <details> do not print their content in every browser, so open them all
// for printing and put them back afterwards.

function initPrint(root) {
  let opened = [];
  window.addEventListener('beforeprint', () => {
    opened = Array.from(root.querySelectorAll('details:not([open])'));
    opened.forEach((d) => { d.open = true; });
  });
  window.addEventListener('afterprint', () => {
    opened.forEach((d) => { d.open = false; });
    opened = [];
  });
}

// ---- bootstrap ----
// Later tasks add their own init* functions above and one call each below.

function init() {
  const root = document.documentElement;
  const steps = [initTheme, initCopyButtons, initTabs, initFeatureTabs, initToolFilter, initReveals, initCounters, initTerminal, initPrint];
  steps.forEach((step) => {
    try { step(step === initTheme ? root : document); } catch (e) { /* one feature failing must not stop the rest */ }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
