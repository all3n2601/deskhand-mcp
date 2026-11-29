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
// The static HTML is plain buttons and three stacked panels, each with its own
// heading, so it is honest without script. This adds the tab semantics, shows one
// panel at a time and hides the panel headings (the buttons name the panels then).

function initTabs(root) {
  const container = root.querySelector('#install-tabs');
  const list = container && container.querySelector('.tab-list');
  if (!container || !list) return;
  const tabs = Array.from(list.querySelectorAll('button[data-panel]'));
  const panelOf = (tab) => root.getElementById(tab.getAttribute('data-panel'));
  if (!tabs.length || tabs.some((t) => !panelOf(t))) return;

  list.setAttribute('role', 'tablist');
  const label = list.getAttribute('data-label');
  if (label) list.setAttribute('aria-label', label);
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

  const saved = safeStorage.get('deskhand-tab');
  select(tabs.find((t) => t.id === saved) || tabs[0], false);
  container.classList.add('is-enhanced');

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

// ---- hero scene: two cursors ----
// The markup in #hero-scene is the final frame. When the scene is on screen this
// replays it: the user types in the editor while the agent pointer fills the four
// form fields (e3, e7, e12, e15) and stops short of submitting. The readout never
// changes. It pauses off screen and in hidden tabs; under reduced motion, or if
// anything throws, the final frame is put back and left still.

const motionQuery = () => (window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null);
const onQueryChange = (query, fn) => {
  if (!query) return;
  if (query.addEventListener) query.addEventListener('change', fn);
  else if (query.addListener) query.addListener(fn);
};

function initHeroScene(root) {
  const scene = root.querySelector('#hero-scene');
  const desk = scene && scene.querySelector('.desk');
  if (!desk) return;
  const code = desk.querySelector('.code code');
  const caret = desk.querySelector('.caret');
  const gutter = Array.from(desk.querySelectorAll('.gutter i'));
  const user = desk.querySelector('.user-ptr');
  const formBody = desk.querySelector('.form-body');
  const agent = desk.querySelector('.agent');
  const status = desk.querySelector('.form-status');
  const fields = Array.from(desk.querySelectorAll('.field')).map((el) => {
    const value = el.querySelector('.field-value');
    return { el, value, box: el.querySelector('.field-box'), text: value ? value.textContent : '' };
  });
  if (!code || !caret || !formBody || !agent || !status || !fields.length || fields.some((f) => !f.value || !f.box)) return;
  if (!('IntersectionObserver' in window)) return; // cannot pause off screen: keep the still frame

  // The editor's text nodes in order, so typing keeps the syntax colors.
  const typed = [];
  const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) typed.push({ node: walker.currentNode, text: walker.currentNode.nodeValue });

  const STOP = {};
  let gen = 0;
  let running = false;
  let broken = false; // a real error happened: stay on the still frame for good
  let visible = false;
  let waiters = [];
  const playing = () => visible && !document.hidden;

  function showFinal() {
    desk.classList.remove('is-live', 'is-paused');
    typed.forEach((t) => { t.node.nodeValue = t.text; });
    code.appendChild(caret);
    gutter.forEach((g) => g.classList.add('on'));
    fields.forEach((f) => {
      f.value.textContent = f.text;
      f.el.classList.remove('is-target');
      f.el.classList.add('is-done');
    });
    status.classList.add('is-shown');
    agent.classList.remove('is-hidden', 'is-click');
    ['--ax', '--ay'].forEach((p) => agent.style.removeProperty(p));
    if (user) ['--ux', '--uy'].forEach((p) => user.style.removeProperty(p));
  }

  function sync() {
    desk.classList.toggle('is-paused', running && !playing());
    if (!playing()) return;
    const ready = waiters;
    waiters = [];
    ready.forEach((resolve) => resolve());
  }

  // wait(ms): sleeps, then holds while paused, then stops a cancelled run.
  const makeWait = (mine) => (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))
    .then(() => (playing() ? null : new Promise((resolve) => waiters.push(resolve))))
    .then(() => { if (mine !== gen) throw STOP; });

  function point(x, y) {
    agent.style.setProperty('--ax', Math.round(x) + 'px');
    agent.style.setProperty('--ay', Math.round(y) + 'px');
  }
  function aimAt(el, fx, fy) {
    const b = formBody.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    point(r.left - b.left + r.width * fx, r.top - b.top + r.height * fy);
  }
  function click() {
    agent.classList.remove('is-click');
    void agent.offsetWidth; // restart the ring animation
    agent.classList.add('is-click');
  }

  async function typeEditor(wait) {
    let line = 0;
    gutter.forEach((g, i) => g.classList.toggle('on', i === 0));
    for (const t of typed) {
      t.node.parentNode.insertBefore(caret, t.node.nextSibling);
      for (const ch of t.text) {
        t.node.nodeValue += ch;
        if (ch === '\n') {
          line += 1;
          if (gutter[line]) gutter[line].classList.add('on');
        }
        await wait(ch === '\n' ? 300 : ch === ' ' ? 70 : 34 + Math.random() * 52);
      }
    }
  }

  async function fillForm(wait) {
    const b = () => formBody.getBoundingClientRect();
    point(b().width * 0.78, b().height * 0.04);
    await wait(1100); // the trail settles while the pointer is invisible
    agent.classList.remove('is-hidden');
    await wait(600);
    for (const f of fields) {
      aimAt(f.box, 0.62, 0.62);
      await wait(900);
      f.el.classList.add('is-target');
      click();
      await wait(380);
      for (const ch of f.text) {
        f.value.textContent += ch;
        await wait(38 + Math.random() * 34);
      }
      await wait(220);
      f.el.classList.add('is-done');
      await wait(420);
      f.el.classList.remove('is-target');
    }
    // step back from the form and leave it unsubmitted
    const foot = (formBody.querySelector('.form-foot') || fields[fields.length - 1].box).getBoundingClientRect();
    point(b().width * 0.56, foot.bottom - b().top + 12);
    await wait(700);
    status.classList.add('is-shown');
  }

  async function drift(wait) {
    if (!user) return;
    const spots = [[0, 0], [7, -4], [3, 5], [-5, 2]];
    for (let i = 1; ; i += 1) {
      await wait(2600);
      user.style.setProperty('--ux', spots[i % spots.length][0] + 'px');
      user.style.setProperty('--uy', spots[i % spots.length][1] + 'px');
    }
  }

  async function cycle(wait) {
    agent.classList.add('is-hidden');
    await wait(450);
    status.classList.remove('is-shown');
    fields.forEach((f) => {
      f.el.classList.remove('is-done', 'is-target');
      f.value.textContent = '';
    });
    typed.forEach((t) => { t.node.nodeValue = ''; });
    await Promise.all([typeEditor(wait), fillForm(wait)]);
    await wait(2600);
  }

  function start() {
    if (broken) return;
    gen += 1;
    const mine = gen;
    const wait = makeWait(mine);
    running = true;
    agent.classList.add('is-hidden');
    desk.classList.add('is-live');
    sync();
    const fail = (e) => {
      if (e === STOP || mine !== gen) return;
      broken = true;
      stop(); // put the final frame back and stay still
    };
    (async () => { for (;;) await cycle(wait); })().catch(fail);
    drift(wait).catch(fail);
  }

  function stop() {
    gen += 1;
    running = false;
    waiters = [];
    showFinal();
  }

  const query = motionQuery();
  const reduce = () => !!(query && query.matches);

  const observer = new IntersectionObserver((entries) => {
    visible = entries[entries.length - 1].isIntersecting;
    if (visible && !running && !reduce()) start();
    sync();
  }, { threshold: 0.2 });
  observer.observe(scene);
  document.addEventListener('visibilitychange', sync);
  onQueryChange(query, () => {
    if (reduce()) stop();
    else if (visible && !running) start();
  });
}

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

// ---- bootstrap ----
// Later tasks add their own init* functions above and one call each below.

function init() {
  const root = document.documentElement;
  const steps = [initTheme, initCopyButtons, initTabs, initToolFilter, initReveals, initCounters, initHeroScene, initTerminal];
  steps.forEach((step) => {
    try { step(step === initTheme ? root : document); } catch (e) { /* one feature failing must not stop the rest */ }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
