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

// ---- tools palette ----
// The static HTML lists all 55 tools in #tool-grid, grouped by area, with each
// tool's one-line description and example call in data attributes. This turns the
// panel into a command palette: a search box (combobox) over a results listbox,
// area tiles (#tool-filter), a detail pane, and "Show all 55" for the full list.
// Until it has finished, the palette keeps its no-script look (CSS keys the
// search UI on .is-enhanced, added last).

function initPalette(root) {
  const palette = root.querySelector('#palette');
  const grid = root.querySelector('#tool-grid');
  const filter = root.querySelector('#tool-filter');
  const input = root.querySelector('#tool-search');
  const list = root.querySelector('#pal-results');
  const detail = root.querySelector('#pal-detail');
  const count = root.querySelector('#pal-count');
  const empty = root.querySelector('#pal-empty');
  const emptyQ = root.querySelector('#pal-empty-q');
  if (!palette || !grid || !filter || !input || !list || !detail || !count || !empty) return;
  const all = palette.querySelector('.pal-all');
  const more = palette.querySelector('.pal-more');
  const box = list.parentElement;

  const tools = Array.from(grid.querySelectorAll('li.chip')).map((chip, i) => ({
    i,
    chip,
    name: chip.textContent.trim(),
    area: chip.getAttribute('data-area') || '',
    desc: chip.getAttribute('data-desc') || '',
    eg: chip.getAttribute('data-eg'),
    note: chip.getAttribute('data-note'),
    mac: chip.hasAttribute('data-macos'),
    chrome: chip.hasAttribute('data-chrome'),
    pick: chip.hasAttribute('data-pick'),
  }));
  if (!tools.length) return;
  const total = tools.length;
  const tiles = Array.from(filter.querySelectorAll('button[data-area]'));
  let area = 'All';
  let shown = [];
  let active = -1;

  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };

  function compute() {
    const q = input.value.trim().toLowerCase();
    const pool = tools.filter((t) => area === 'All' || t.area === area);
    if (!q) {
      shown = area === 'All' ? pool.filter((t) => t.pick) : pool;
      return q;
    }
    const qn = q.replace(/\s+/g, '_');
    const words = q.split(/\s+/);
    const rank = (t) => (t.name === qn ? 0 : t.name.startsWith(qn) ? 1 : t.name.includes(qn) ? 2 : 3);
    shown = pool
      .filter((t) => {
        const hay = `${t.name} ${t.name.replace(/_/g, ' ')} ${t.desc} ${t.area}`.toLowerCase();
        return t.name.includes(qn) || words.every((w) => hay.includes(w));
      })
      .sort((a, b) => rank(a) - rank(b) || a.i - b.i);
    return q;
  }

  function nameNode(t, q) {
    const span = el('span', 'row-name');
    const qn = q.replace(/\s+/g, '_');
    const at = qn ? t.name.indexOf(qn) : -1;
    if (at < 0) {
      span.textContent = t.name;
    } else {
      span.append(t.name.slice(0, at), el('mark', null, t.name.slice(at, at + qn.length)), t.name.slice(at + qn.length));
    }
    return span;
  }

  function renderDetail(t) {
    detail.textContent = '';
    if (!t) {
      detail.removeAttribute('data-area');
      detail.append(el('p', 'det-desc', 'Search by name or by what a tool does, such as "tab" or "text".'));
      return;
    }
    detail.setAttribute('data-area', t.area);
    detail.append(el('p', 'det-area', t.area), el('p', 'det-name', t.name), el('p', 'det-desc', t.desc));
    const plat = el('p', 'det-plat');
    plat.append(el('span', 'det-call-label', 'listed on'));
    if (t.mac) plat.append(el('span', 'tag', 'macOS only'));
    else plat.append(el('span', 'tag', 'macOS'), el('span', 'tag', 'Windows'), el('span', 'tag', 'Linux'));
    if (t.chrome) plat.append(el('span', 'tag warn', 'Chrome debugging bridge only'));
    detail.append(plat);
    if (t.eg) {
      const call = el('div', 'det-call');
      const pre = el('pre');
      pre.append(el('span', 'tool', t.name), ' ' + t.eg);
      call.append(el('p', 'det-call-label', 'example call'), pre);
      if (t.note) call.append(el('p', 'det-note', t.note));
      detail.append(call);
    }
  }

  function select(index, scroll) {
    const rows = Array.from(list.children);
    if (!rows.length) {
      active = -1;
      input.removeAttribute('aria-activedescendant');
      renderDetail(null);
      return;
    }
    active = (index + rows.length) % rows.length;
    rows.forEach((row, i) => row.setAttribute('aria-selected', i === active ? 'true' : 'false'));
    const row = rows[active];
    input.setAttribute('aria-activedescendant', row.id);
    renderDetail(shown[active]);
    if (scroll) {
      // Scroll inside the list only; never move the page.
      const top = row.offsetTop;
      const bottom = top + row.offsetHeight;
      if (top < box.scrollTop + 4) box.scrollTop = top - 8;
      else if (bottom > box.scrollTop + box.clientHeight - 4) box.scrollTop = bottom - box.clientHeight + 8;
    }
  }

  function render() {
    const q = compute();
    list.textContent = '';
    shown.forEach((t, i) => {
      const row = el('li');
      row.id = `opt-${t.name}`;
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      row.setAttribute('data-area', t.area);
      row.append(nameNode(t, q), el('span', 'row-desc', t.desc));
      if (t.mac) {
        const mac = el('span', 'mac-key', 'mac');
        mac.setAttribute('aria-label', 'macOS only');
        row.append(mac);
      }
      row.addEventListener('click', () => {
        select(i, false);
        commit();
      });
      list.append(row);
    });
    const none = shown.length === 0;
    empty.hidden = !none;
    list.hidden = none;
    if (emptyQ) emptyQ.textContent = input.value.trim();
    const emptyArea = root.querySelector('#pal-empty-area');
    if (emptyArea) emptyArea.textContent = area === 'All' ? '' : ` in ${area}`;
    count.textContent = !q && area === 'All' ? `Suggested: ${shown.length} of ${total}` : `${shown.length} of ${total}`;
    box.scrollTop = 0;
    select(0, false);
  }

  function commit() {
    const t = shown[active];
    if (!t) return;
    announce(`${t.name}: ${t.desc}`);
    detail.classList.remove('is-picked');
    void detail.offsetWidth; // restart the confirmation animation
    detail.classList.add('is-picked');
    // When the detail pane sits below the list (narrow screens), bring it into view.
    const r = detail.getBoundingClientRect();
    if (r.top > window.innerHeight - 80) detail.scrollIntoView({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  function setArea(next) {
    area = next;
    tiles.forEach((b) => {
      const on = b.getAttribute('data-area') === area;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (b.parentElement) b.parentElement.classList.toggle('is-on', on);
    });
    tools.forEach((t) => { t.chip.hidden = area !== 'All' && t.area !== area; });
    render();
  }

  tiles.forEach((b) => {
    const a = b.getAttribute('data-area');
    const n = a === 'All' ? total : tools.filter((t) => t.area === a).length;
    b.setAttribute('aria-label', `${a}, ${n} tools`);
    b.addEventListener('click', () => setArea(a));
  });

  input.addEventListener('input', render);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (shown.length) select(active + (event.key === 'ArrowDown' ? 1 : -1), true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      if (input.value) {
        event.preventDefault();
        input.value = '';
        render();
      } else if (area !== 'All') {
        event.preventDefault();
        setArea('All');
      }
    }
  });

  const clear = empty.querySelector('.pal-clear');
  if (clear) {
    clear.addEventListener('click', () => {
      input.value = '';
      render();
      input.focus();
    });
  }

  // "Show all 55": the full list, names only; a name picks that tool above.
  if (all && more) {
    more.addEventListener('click', () => {
      const open = all.hidden;
      all.hidden = !open;
      more.setAttribute('aria-expanded', open ? 'true' : 'false');
      more.textContent = open ? 'Hide the full list' : `Show all ${total}`;
    });
    tools.forEach((t) => {
      const b = el('button', 'chip-btn', t.name);
      b.type = 'button';
      b.addEventListener('click', () => {
        input.value = t.name;
        render();
        commit();
        input.focus({ preventScroll: true });
        const body = palette.querySelector('.pal-body');
        if (body && body.getBoundingClientRect().top < 0) body.scrollIntoView({ block: 'start', behavior: reducedMotion() ? 'auto' : 'smooth' });
      });
      t.chip.textContent = '';
      t.chip.append(b);
    });
  }

  render();
  if (all && more) all.hidden = true;
  palette.classList.add('is-enhanced');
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

// ---- depth: scroll parallax, pointer tilt in the hero, and the nav state ----
// Every [data-depth] element is offset by how far its section sits from the middle
// of the viewport: a positive depth lags behind the scroll (it reads as further
// away), a negative one runs ahead (nearer). Inside #hero-shots, [data-tilt] adds a
// small shift toward the pointer, more for nearer layers. <html> gets --sy (the
// scroll offset, for the fixed sky) and .is-scrolled. With reduced motion nothing is offset, and a change of that
// setting clears or restores the offsets live.

function initDepth(root) {
  const html = root.documentElement;
  const query = motionQuery();
  const reduce = () => !!(query && query.matches);
  const raf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  if (!raf) return;

  const items = Array.from(root.querySelectorAll('[data-depth]')).map((el) => ({
    el,
    depth: parseFloat(el.getAttribute('data-depth')) || 0,
    tilt: parseFloat(el.getAttribute('data-tilt')) || 0,
    host: el.closest('section, footer') || el.parentElement,
  }));
  const stage = root.querySelector('#hero-shots');
  let mx = 0;
  let my = 0;
  let tx = 0;
  let ty = 0;
  let queued = false;

  function clear() {
    items.forEach(({ el }) => {
      el.style.removeProperty('--px');
      el.style.removeProperty('--py');
    });
    html.style.removeProperty('--sy');
  }

  function frame() {
    queued = false;
    // Read everything first (scroll, viewport, every host box), then write, so
    // the loop never forces a layout between its own style changes.
    const y = window.scrollY || html.scrollTop || 0;
    const reduced = reduce();
    const vh = window.innerHeight || html.clientHeight;
    const scale = window.innerWidth < 700 ? 0.5 : 1; // less travel on small screens
    const boxes = new Map();
    if (!reduced) items.forEach((item) => {
      if (!boxes.has(item.host)) boxes.set(item.host, item.host.getBoundingClientRect());
    });

    html.classList.toggle('is-scrolled', y > 24);
    if (reduced) return;
    html.style.setProperty('--sy', y.toFixed(0));
    // ease the pointer so the tilt glides instead of snapping
    mx += (tx - mx) * 0.12;
    my += (ty - my) * 0.12;
    items.forEach((item) => {
      const r = boxes.get(item.host);
      if (r.bottom < -vh || r.top > vh * 2) return; // far off screen: leave it be
      const offset = r.top + Math.min(r.height, vh) / 2 - vh / 2;
      const py = -offset * item.depth * scale;
      const px = item.tilt ? mx * item.tilt : 0;
      const pyt = item.tilt ? py + my * item.tilt * 0.6 : py;
      item.el.style.setProperty('--px', `${px.toFixed(1)}px`);
      item.el.style.setProperty('--py', `${pyt.toFixed(1)}px`);
    });
    if (Math.abs(tx - mx) > 0.002 || Math.abs(ty - my) > 0.002) queue();
  }

  function queue() {
    if (queued) return;
    queued = true;
    raf(frame);
  }

  window.addEventListener('scroll', queue, { passive: true });
  window.addEventListener('resize', queue, { passive: true });
  if (stage && window.matchMedia && window.matchMedia('(pointer: fine)').matches) {
    const hero = stage.closest('section') || stage;
    hero.addEventListener('pointermove', (event) => {
      tx = (event.clientX / window.innerWidth) * 2 - 1;
      ty = (event.clientY / window.innerHeight) * 2 - 1;
      queue();
    }, { passive: true });
    hero.addEventListener('pointerleave', () => {
      tx = 0;
      ty = 0;
      queue();
    }, { passive: true });
  }
  onQueryChange(query, () => {
    if (reduce()) clear();
    queue();
  });
  queue();
}

// ---- recordings: started by script, never with reduced motion, always pausable ----
// The <video> elements carry no autoplay and keep their native controls, so with
// script off nothing moves unless the visitor presses play. Here, when reduced
// motion is off, the controls give way to one Pause / Play button per figure
// (.vid-toggle), and each video plays while it is on screen. A visitor's pause
// sticks: scrolling back does not restart it. With reduced motion nothing plays
// on its own, the native controls stay and the button is hidden.

function initVideos(root) {
  const toggles = Array.from(root.querySelectorAll('.vid-toggle'));
  const groups = toggles.map((button) => {
    const figure = button.closest('figure');
    return { button, bar: button.parentElement, videos: figure ? Array.from(figure.querySelectorAll('video')) : [], paused: false };
  }).filter((g) => g.videos.length);
  if (!groups.length) return;
  const query = motionQuery();
  const reduce = () => !!(query && query.matches);
  const visible = new Set();
  const play = (v) => {
    const p = v.play();
    if (p && p.catch) p.catch(() => { /* playback refused: the poster stays */ });
  };

  function sync(g) {
    const auto = !reduce();
    g.bar.hidden = !auto;
    g.videos.forEach((v) => {
      v.controls = !auto;
      if (!auto) return;
      if (g.paused || !visible.has(v)) v.pause();
      else play(v);
    });
    g.button.setAttribute('data-paused', g.paused ? 'true' : 'false');
    g.button.textContent = g.paused ? 'Play' : 'Pause';
    g.button.setAttribute('aria-label', g.paused ? 'Play the recordings' : 'Pause the recordings');
  }

  groups.forEach((g) => {
    g.button.addEventListener('click', () => {
      g.paused = !g.paused;
      sync(g);
    });
  });

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) visible.add(entry.target);
        else visible.delete(entry.target);
      });
      groups.forEach(sync);
    }, { threshold: 0.25 });
    groups.forEach((g) => g.videos.forEach((v) => observer.observe(v)));
  } else {
    groups.forEach((g) => g.videos.forEach((v) => visible.add(v)));
  }
  onQueryChange(query, () => groups.forEach(sync));
  groups.forEach(sync);
}

// ---- hero replay ----
// A recorded three-client session replayed over the pre-rendered hero. All of the
// text is in the markup already; playback only toggles classes and types into
// the note, so with script off, or reduced motion, the finished state is shown.
//
// MARKUP CONTRACT (Task 3 builds to this):
//   <script type="application/json" id="replay-data"> = { steps: [{ agent, tool,
//   startMs, endMs }] }, those fields of docs/site/replay.json's steps (nothing
//   else is read), loaded after <script src="replay-timing.js">
//   (defines window.DeskhandReplay).
//   #hero-shots                  container; the cursor is positioned inside it
//                                (it should be position: relative).
//   [data-step="<i>"]            one element per replay.json step, i = index in
//                                steps; pre-rendered and visible when static.
//                                Optional data-step-target="<name>" names the
//                                [data-target] the cursor moves to on reveal.
//   [data-chip="agent-1|2|3"]    tab chip per agent: gets .is-active while the
//                                agent works and .is-done after its last step.
//   [data-note]                  the TextEdit text holding the final note text;
//                                the player types it in, then restores it.
//   [data-cursor]                absolutely positioned; moved with a transform.
//   [data-target="<name>"]       things the cursor can point at.
//   [data-replay-toggle]         Pause / Play button; label and aria-label are set.
// Hidden-until-revealed steps get .is-pending (removed on reveal); the playing
// container gets .is-replaying. Nothing is ever removed from the DOM; the note's
// original markup is saved and restored, and is aria-hidden only while partly typed.
// A visitor's Pause freezes the current frame; leaving the viewport pauses and
// returning resumes where it stopped. The loop does not restart while a step's
// <details> is open. Any error ends playback in the finished state for good.

function initReplay(root) {
  const shots = root.querySelector('#hero-shots');
  const dataEl = root.querySelector('#replay-data');
  const timing = window.DeskhandReplay;
  if (!shots || !dataEl || !timing) return;
  let data;
  try { data = JSON.parse(dataEl.textContent); } catch (e) { return; }
  const steps = data.steps || [];
  const rows = steps.map((_, i) => shots.querySelector('[data-step="' + i + '"]'));
  const chips = {};
  shots.querySelectorAll('[data-chip]').forEach((c) => { chips[c.getAttribute('data-chip')] = c; });
  const note = shots.querySelector('[data-note]');
  const cursor = shots.querySelector('[data-cursor]');
  const button = root.querySelector('[data-replay-toggle]');
  const noteHTML = note ? note.innerHTML : '';
  const fullNote = note ? note.textContent : '';
  const lastOf = {};
  steps.forEach((s, i) => { lastOf[s.agent] = i; });
  const typeAt = steps.findIndex((s) => s.tool === 'set_value');
  const timeline = timing.schedule(steps);

  const query = motionQuery();
  const reduce = () => !!(query && query.matches);
  let paused = false;
  let inView = false;
  let timer = 0;
  let queue = [];
  let pos = 0;
  let elapsed = 0;
  let restart = false;
  let failed = false; // a tick threw: stay in the finished state from now on
  let t0 = 0;
  const CHAR_MS = 35; // typing speed for the note
  const AFTER_TYPING_MS = 450; // pause between the last character and the next step
  const HOLD_MS = 3000; // the finished frame stays this long before the loop restarts
  const OPEN_RECHECK_MS = 1000; // while a step is expanded, look again this often before restarting

  function finished() {
    rows.forEach((r) => r && r.classList.remove('is-pending'));
    Object.keys(chips).forEach((k) => { chips[k].classList.remove('is-active'); chips[k].classList.add('is-done'); });
    if (note) {
      note.innerHTML = noteHTML;
      note.removeAttribute('aria-hidden');
    }
    if (cursor) { cursor.style.opacity = ''; cursor.style.transform = ''; }
    shots.classList.remove('is-replaying');
  }

  function reset() {
    shots.classList.add('is-replaying');
    rows.forEach((r) => r && r.classList.add('is-pending'));
    Object.keys(chips).forEach((k) => chips[k].classList.remove('is-active', 'is-done'));
    if (note && typeAt >= 0) { note.textContent = ''; note.setAttribute('aria-hidden', 'true'); }
    if (cursor) cursor.style.opacity = '0';
  }

  function pointAt(name) {
    const target = name && shots.querySelector('[data-target="' + name + '"]');
    if (!cursor || !target) return;
    const a = shots.getBoundingClientRect();
    const b = target.getBoundingClientRect();
    cursor.style.opacity = '1';
    cursor.style.transform = 'translate(' + Math.round(b.left - a.left + b.width / 2) + 'px,' + Math.round(b.top - a.top + b.height / 2) + 'px)';
  }

  function reveal(i) {
    const row = rows[i];
    const step = steps[i];
    if (row) {
      row.classList.remove('is-pending');
      pointAt(row.getAttribute('data-step-target'));
    }
    const chip = chips[step.agent];
    if (chip) {
      chip.classList.add('is-active');
      if (lastOf[step.agent] === i) { chip.classList.remove('is-active'); chip.classList.add('is-done'); }
    }
  }

  function build() {
    queue = [];
    const times = timeline.map((t) => ({ index: t.index, at: t.atMs }));
    if (note && typeAt >= 0) {
      const k = times.findIndex((t) => t.index === typeAt);
      const start = times[k].at;
      for (let n = 1; n <= fullNote.length; n++) {
        queue.push({
          at: start + n * CHAR_MS,
          run: () => {
            note.textContent = fullNote.slice(0, n);
            // the whole note is there: screen readers may read it again
            if (n === fullNote.length) note.removeAttribute('aria-hidden');
          },
        });
      }
      // The steps after set_value (the writer's read-back, the close click and its
      // final check, and so the cursor's move to the close button) wait until the
      // note is typed; they shift together and keep their order and spacing.
      const later = times.slice(k + 1);
      if (later.length) {
        const shift = Math.max(0, start + fullNote.length * CHAR_MS + AFTER_TYPING_MS - later[0].at);
        later.forEach((t) => { t.at += shift; });
      }
    }
    times.forEach((t) => queue.push({ at: t.at, run: () => reveal(t.index) }));
    queue.sort((a, b) => a.at - b.at);
    const end = queue.length ? queue[queue.length - 1].at : 0;
    queue.push({ at: end + HOLD_MS, run: () => { restart = true; } });
  }

  function tick() {
    timer = 0;
    try {
      const now = performance.now() - t0;
      while (pos < queue.length && queue[pos].at <= now) queue[pos++].run();
      if (restart) {
        // a visitor reading an expanded step keeps it: restart once they close it
        if (shots.querySelector('.rp-step details[open]')) { timer = setTimeout(tick, OPEN_RECHECK_MS); return; }
        restart = false;
        begin();
        return;
      }
      if (pos < queue.length) timer = setTimeout(tick, Math.max(0, queue[pos].at - now));
    } catch (e) {
      if (timer) clearTimeout(timer);
      timer = 0;
      queue = [];
      failed = true;
      finished();
    }
  }

  function begin() {
    reset();
    build();
    pos = 0;
    elapsed = 0;
    t0 = performance.now();
    tick();
  }

  function stop() {
    if (timer) { clearTimeout(timer); timer = 0; elapsed = performance.now() - t0; }
  }

  function resume() {
    if (timer) return;
    if (failed) { finished(); return; }
    if (!queue.length) { begin(); return; }
    // at the end of a loop, tick restarts it (unless a step is open)
    if (pos >= queue.length) restart = true;
    t0 = performance.now() - elapsed;
    tick();
  }

  function sync() {
    if (reduce()) {
      stop();
      queue = [];
      finished();
    } else if (paused || !inView) {
      stop();
    } else {
      resume();
    }
    if (button) {
      button.hidden = reduce();
      button.setAttribute('data-paused', paused ? 'true' : 'false');
      button.textContent = paused ? 'Play' : 'Pause';
      button.setAttribute('aria-label', paused ? 'Play the replay' : 'Pause the replay');
    }
  }

  if (button) button.addEventListener('click', () => { paused = !paused; sync(); });
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      entries.forEach((e) => { inView = e.isIntersecting; });
      sync();
    }, { threshold: 0.25 }).observe(shots);
  } else {
    inView = true;
  }
  onQueryChange(query, sync);
  sync();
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
  const steps = [initTheme, initCopyButtons, initTabs, initFeatureTabs, initPalette, initReveals, initCounters, initTerminal, initDepth, initVideos, initReplay, initPrint];
  steps.forEach((step) => {
    try { step(step === initTheme ? root : document); } catch (e) { /* one feature failing must not stop the rest */ }
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
