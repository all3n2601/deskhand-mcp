#!/usr/bin/env node
// Checks that docs/site/ meets the rules the Pages site was designed under:
// honest content (README wording, the published state of the npm package, registry entry and release), no external
// requests, the hooks the CSS and JS rely on, and a small total size.
// Node built-ins only. Exits 0 when everything passes, 1 with one line per failure.
//
//   node scripts/site-check.mjs [--site-dir <dir>]
//
// --site-dir (or SITE_DIR) checks another copy of docs/site, for example one with
// test media; the README, npm/package.json and the generator still come from this repo.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('..', import.meta.url));
const siteArg = process.argv.indexOf('--site-dir');
const siteDir = resolve(siteArg > 0 && process.argv[siteArg + 1] ? process.argv[siteArg + 1] : process.env.SITE_DIR || join(root, 'docs', 'site'));
const indexPath = join(siteDir, 'index.html');
const readmePath = join(root, 'README.md');

const HEADLINE = 'Your agent uses the computer. You keep using it.';
const INSTALL_CMD = 'claude mcp add deskhand -- npx -y deskhand-mcp';
const BUILT_CMD = 'claude mcp add deskhand -- /path/to/deskhand';
const NUMBERS = ['0.008', '0.041', '0.132'];
const AREAS = ['See', 'Act', 'Clipboard', 'Browser', 'File picker'];
const MAX_BYTES = 400_000;
const SECTION_IDS = ['top', 'steps', 'how', 'live', 'why', 'tools', 'measurements', 'install', 'faq', 'limits', 'try', 'credits'];
const HOOK_IDS = ['hero-shots', 'transcript', 'terminal', 'tool-filter', 'tool-grid', 'install-tabs', 'feature-tabs', 'theme-toggle'];
// The hero film: its caption, word for word, dated (UTC) from img/hero-take.json's
// startedAt. When the take was sped up, a bracket " [N× speed.]" follows, N from
// img/hero-take.json (written by compose-hero.mjs).
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const utcDay = (iso) => { const d = new Date(iso); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const FILM_CAPTION_ON = (date) => `A real Claude session in T3 Code driving Deskhand, filmed window by window on ${date}. The browser is a throwaway profile; nothing on screen was staged.`;
const FILM_BRACKET = / \[\d+(\.\d)?× speed\.\]$/;
// The film's text alternative: a <details> under the video listing the take's
// calls in order, from hero-take.transcript.json.
const FILM_CALLS = 'hero-take.transcript.json';
const FILM_CALLS_SUMMARY = 'What happens in the film';
// The page's total (docs/site without these two files), each video file, and the poster.
const FILM_VIDEOS = ['img/hero-take.webm', 'img/hero-take.mp4'];
const FILM_POSTER = 'img/hero-take.webp';
const FILM_JSON = 'img/hero-take.json';
const FILM_JSON_KEYS = ['durationMs', 'speed', 'startedAt', 'width', 'height'];
const FILM_VIDEO_MAX = 1_500_000;
const FILM_POSTER_MAX = 40_000;
const FILM_MISSING = 'hero-take.* missing: film the take (Task 5)';
// The step-by-step transcript: its caption, word for word, and how a step's real duration is shown.
const REPLAY_CAPTION = 'A separate recorded run, 10 December 2026: three Deskhand clients driven by scripts/record-hero-replay.mjs, one browser, then TextEdit. The window frame is drawn by this page; each step shows its real duration.';
const REPLAY_LINK = 'Transcript (JSON, outputs trimmed)';
const replayDuration = (s) => `${((s.endMs - s.startMs) / 1000).toFixed(3)} s`;
const TERMINAL_LINES = [
  'get_app_state',
  'edit_text',
  'appended to e3 via accessibility; verified: value is now "hello  world"',
  'error: foreground_required: background-only mode refused to activate an app',
];

// "Nothing from another origin" rules for site.css and site.js, applied whenever
// the file exists. The only URL allowed is the SVG namespace string (needed for
// createElementNS); anything with a scheme, a protocol-relative //host in a
// string or url(), @import, or a dynamic import is rejected.
const SVG_NAMESPACE = /http:\/\/www\.w3\.org\/2000\/svg(?![\w.\-/])/g;
const NO_EXTERNAL = [
  ['a URL with a scheme (only the SVG namespace http://www.w3.org/2000/svg is allowed)', /\b[a-z][a-z0-9+.-]*:\/\//i],
  ['a protocol-relative //host URL', /url\(\s*['"]?\/\/|['"`]\/\/[a-z0-9]/i],
];

// Files later tasks add. While `mustExist` is false a missing file is skipped;
// a task that creates the file flips it to true (one-line change) so it is
// required from then on. `contains` are rules for the file's text; `syntax`
// runs `node --check` on it.
const OPTIONAL_FILES = [
  {
    file: 'site.css',
    mustExist: true, // required since Task 2
    contains: [
      ['prefers-reduced-motion', /prefers-reduced-motion/],
      ['prefers-color-scheme: dark', /prefers-color-scheme:\s*dark/],
      ['[data-theme="dark"]', /\[data-theme=["']?dark["']?\]/],
      ['a "html.reveal-ready .reveal" rule (reveals hide only once site.js marks the page ready)', /html\.reveal-ready\s+\.reveal\b/],
      ['the HIDE rule under "html.reveal-ready .reveal" (opacity: 0), not only the .is-visible rule', /html\.reveal-ready\s+\.reveal\s*\{[^}]*\bopacity:\s*0\s*[;}]/],
      ['the "html.reveal-ready .reveal.is-visible" rule that shows a revealed block (opacity: 1)', /html\.reveal-ready\s+\.reveal\.is-visible\s*\{[^}]*\bopacity:\s*1\s*[;}]/],
      ['a @media print block that shows every .reveal', /@media\s+print\b[^]*?\.reveal\s*\{[^}]*opacity:\s*1/],
      ['an overflow scroll cue (background-attachment local, via "local" in a background layer)', /no-repeat\s+local\b/],
      ['the hero film frame (.film-frame)', /\.film-frame\s*\{/],
    ],
    forbid: [
      ...NO_EXTERNAL,
      ['@import', /@import\b/i],
      ['a rule keyed on [role=tab], [role=tablist] or [role=tabpanel] (style the static classes .tab-list, .tab, .tab-panel so the look is the same before and after script)', /\[role=["']?tab(?:list|panel)?["']?\]/],
    ],
    // Tested with comments removed.
    forbidCode: [
      // Blank-page trap: `.reveal` must never be hidden by the `js` class alone, which
      // the head script sets before site.js has run (or if it never runs). Catches
      // `.js .reveal`, `html.js .reveal`, `body.js .reveal` and `:root.js .reveal`.
      ['a rule selecting ".js ... .reveal" (hide under html.reveal-ready instead)', /(?:^|[\s,>+~}]|html|body|:root)\.js(?![\w-])[^{}]*\.reveal(?![\w-])/],
    ],
  },
  {
    file: 'site.js',
    mustExist: true, // required since Task 3
    syntax: true,
    forbid: [
      ...NO_EXTERNAL,
      ['a dynamic import()', /\bimport\s*\(/],
      ['importScripts', /\bimportScripts\b/],
      ['aria-busy (no live region to pair it with)', /aria-busy/],
      ['the removed replay player (initReplay)', /\binitReplay\b/],
      ['an autoplay attribute (playback starts only in view and without reduced motion)', /\.autoplay\s*=|setAttribute\('autoplay'/],
    ],
    contains: [
      ['the tab semantics added at init: role "tablist"', /setAttribute\('role',\s*'tablist'\)/],
      ['the tab semantics added at init: role "tab" with aria-controls', /setAttribute\('role',\s*'tab'\)[\s\S]*setAttribute\('aria-controls'/],
      ['the tab semantics added at init: role "tabpanel" with aria-labelledby', /setAttribute\('role',\s*'tabpanel'\)[\s\S]*setAttribute\('aria-labelledby'/],
      ['the tab semantics added at init: aria-selected and a roving tabindex', /setAttribute\('aria-selected'[\s\S]*\.tabIndex\s*=/],
      ['a clamped counter progress (Math.max(0, ...)) so it can never print -0', /Math\.max\(0,\s*Math\.min\(/],
      ['a Save-Data check (navigator.connection.saveData) that starts the videos paused: poster and Play, no autoplay', /const\s+saveData\s*=\s*!!\(navigator\.connection\s*&&\s*navigator\.connection\.saveData\)[\s\S]*paused:\s*saveData\b/],
      ['a reveal-ready class added only inside a try with a catch that shows every reveal', /try\s*\{[\s\S]*observe\([\s\S]*classList\.add\('reveal-ready'\)[\s\S]*\}\s*catch[\s\S]*classList\.remove\('reveal-ready'\)/],
    ],
  },
];

const failures = [];
let passed = 0;
function check(ok, message) {
  if (ok) passed += 1;
  else failures.push(message);
}
function finish() {
  if (failures.length) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    console.error(`site-check: ${failures.length} failed, ${passed} passed`);
    process.exit(1);
  }
  console.log(`site-check: ${passed} checks passed`);
}

// ---- small HTML helpers (the page is hand-written, so regexes are enough) ----

function decode(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}
function textOf(html) {
  return decode(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<[^>]*>/g, ''),
  );
}
const collapse = (s) => s.replace(/\s+/g, ' ').trim();

function parseAttrs(tag) {
  const attrs = {};
  const body = tag.replace(/^<[^\s>/]+/, '').replace(/\/?>$/, '');
  for (const m of body.matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}
function openTags(html, name) {
  const re = new RegExp(`<${name}\\b[^>]*>`, 'gi');
  return [...html.matchAll(re)].map((m) => ({ raw: m[0], attrs: parseAttrs(m[0]), index: m.index }));
}
function elementById(html, id) {
  const open = new RegExp(`<([a-zA-Z0-9]+)\\b[^>]*\\sid="${id}"[^>]*>`).exec(html);
  if (!open) return null;
  const tag = open[1].toLowerCase();
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
  const start = open.index + open[0].length;
  re.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return { attrs: parseAttrs(open[0]), inner: html.slice(start, m.index) };
  }
  return null;
}
function elementsWithAttr(html, attr) {
  // Returns {tag, attrs, inner} for elements carrying `attr`; inner is up to the matching close.
  const out = [];
  const re = new RegExp(`<([a-zA-Z0-9]+)\\b[^>]*\\s${attr}(?=[\\s=/>])[^>]*>`, 'g');
  for (const open of html.matchAll(re)) {
    const tag = open[1].toLowerCase();
    const start = open.index + open[0].length;
    const closeRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'gi');
    closeRe.lastIndex = start;
    let depth = 1;
    let m;
    let inner = '';
    while ((m = closeRe.exec(html))) {
      depth += m[1] ? -1 : 1;
      if (depth === 0) {
        inner = html.slice(start, m.index);
        break;
      }
    }
    out.push({ tag, attrs: parseAttrs(open[0]), inner });
  }
  return out;
}
function dirSize(dir) {
  let total = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    total += s.isDirectory() ? dirSize(p) : s.size;
  }
  return total;
}
const isExternal = (u) => /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(u.trim()) && !/^data:/i.test(u.trim());

// ---- the README is the source of truth for the tool names ----

function readmeTools(readme) {
  const afterHeading = readme.split(/^## Tools \(56\)[ \t]*$/m)[1];
  if (!afterHeading) return null;
  const section = afterHeading.split(/^## /m)[0];
  const tools = [];
  for (const line of section.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 2) continue;
    const area = cells[0].replace(/\s*\(macOS\)\s*$/, '');
    for (const m of cells[1].matchAll(/`([^`]+)`/g)) tools.push({ area, name: m[1] });
  }
  return tools;
}

// ---- run ----

if (!existsSync(indexPath)) {
  failures.push('docs/site/index.html is missing');
  finish();
}
const raw = readFileSync(indexPath, 'utf8');
const html = raw.replace(/<!--[\s\S]*?-->/g, '');
const readme = readFileSync(readmePath, 'utf8');
const pageText = collapse(textOf(html));

// headline
{
  const h1 = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)];
  check(h1.length === 1, `expected exactly one <h1>, found ${h1.length}`);
  check(h1.length === 1 && collapse(textOf(h1[0][1])) === HEADLINE, `<h1> text must be "${HEADLINE}"`);
}

// honesty: the install path is npx deskhand-mcp (never the unrelated `deskhand` package), the published state matches the repo, no old charts
{
  check(/npx -y deskhand-mcp/i.test(raw), 'the page must give the npx -y deskhand-mcp install command');
  check(!/\bnpx\s+(-y\s+)?deskhand\b(?!-mcp)/i.test(raw), 'the page must not point at the unrelated "deskhand" npm package');
  check(!/\bnpm\s+(i|install|add)\s+(-g\s+)?deskhand\b(?!-mcp)|\byarn\s+add\s+deskhand\b(?!-mcp)|\bpnpm\s+(add|dlx)\s+deskhand\b(?!-mcp)/i.test(raw), 'the page must not install the unrelated "deskhand" package');
  check(/build from source/i.test(pageText), 'install copy must say "build from source"');
  check(!/no release binaries|nothing (is )?(published )?(on|to) npm/i.test(pageText), 'the page must not claim there are no release binaries or nothing on npm');
  check(!/\.github\/resources|resources\//i.test(raw), 'the old charts in .github/resources must not be referenced');
}

// numbers
{
  for (const n of NUMBERS) {
    check(pageText.includes(n), `the number ${n} must appear on the page`);
    check(
      elementsWithAttr(html, 'data-count').some((e) => e.attrs['data-count'] === n),
      `the number ${n} must be in a data-count element`,
    );
  }
  check(/28 November 2026/.test(pageText), 'measurements must be dated 28 November 2026');
  for (const e of elementsWithAttr(html, 'data-count')) {
    check(collapse(textOf(e.inner)) === e.attrs['data-count'], `data-count="${e.attrs['data-count']}" element must contain its final number as text`);
  }
}

// no external requests; asset URLs relative without a leading slash
{
  const bad = [];
  for (const t of openTags(html, 'script')) {
    const src = t.attrs.src;
    if (src === undefined) continue;
    if (isExternal(src) || src.startsWith('/')) bad.push(`<script src="${src}">`);
  }
  for (const t of openTags(html, 'link')) {
    const href = t.attrs.href;
    if (href === undefined) continue;
    if (isExternal(href) || href.startsWith('/')) bad.push(`<link href="${href}">`);
  }
  for (const tag of ['img', 'source', 'iframe', 'video', 'audio', 'embed', 'object', 'track', 'input']) {
    for (const t of openTags(html, tag)) {
      for (const a of ['src', 'srcset', 'data', 'poster']) {
        const v = t.attrs[a];
        if (v !== undefined && (isExternal(v) || v.trim().startsWith('/'))) bad.push(`<${tag} ${a}="${v}">`);
      }
    }
  }
  for (const m of html.matchAll(/url\(\s*(['"]?)(.*?)\1\s*\)/gi)) {
    if (isExternal(m[2]) || m[2].startsWith('/')) bad.push(`url(${m[2]})`);
  }
  check(bad.length === 0, `external or root-relative asset references: ${bad.join(', ')}`);

  const badAnchors = openTags(html, 'a')
    .map((t) => t.attrs.href)
    .filter((h) => h !== undefined && !/^(?:https?:\/\/|mailto:|#)/i.test(h) && (h.startsWith('/') || isExternal(h)));
  check(badAnchors.length === 0, `<a href> must be http(s), mailto, an #anchor or relative without a leading slash: ${badAnchors.join(', ')}`);

  const links = openTags(html, 'link').map((t) => t.attrs.href);
  const scripts = openTags(html, 'script');
  check(links.includes('site.css'), 'index.html must link site.css by relative path');
  check(links.includes('favicon.svg'), 'index.html must link favicon.svg by relative path');
  const siteJs = scripts.find((t) => t.attrs.src === 'site.js');
  check(!!siteJs, 'index.html must load site.js by relative path');
  check(!!siteJs && 'defer' in siteJs.attrs, 'the site.js script tag must have defer');
  check(existsSync(join(siteDir, 'favicon.svg')), 'docs/site/favicon.svg must exist');
}

// structure: sections in order, hooks present, ids unique
{
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  check(dupes.length === 0, `duplicate ids: ${[...new Set(dupes)].join(', ')}`);
  const positions = SECTION_IDS.map((id) => ids.indexOf(id));
  check(positions.every((p) => p >= 0), `missing section ids: ${SECTION_IDS.filter((id, i) => positions[i] < 0).join(', ')}`);
  check(positions.every((p, i) => i === 0 || p > positions[i - 1]), `section ids must appear in this order: ${SECTION_IDS.join(', ')}`);
  for (const id of HOOK_IDS) check(ids.includes(id), `missing hook #${id}`);
  check(openTags(html, 'html')[0]?.attrs.lang === 'en', '<html> needs lang="en"');
  check(openTags(html, 'meta').some((t) => t.attrs.name === 'viewport'), 'missing viewport meta');
}

// buttons: text or aria-label; copy buttons have visible "Copy" and an aria-label
{
  const buttons = [...html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)].map((m) => ({
    attrs: parseAttrs(m[0].slice(0, m[0].indexOf('>') + 1)),
    text: collapse(textOf(m[1])),
  }));
  check(buttons.length > 0, 'no <button> elements found');
  buttons.forEach((b, i) => {
    check(b.text !== '' || (b.attrs['aria-label'] ?? '').trim() !== '', `button #${i + 1} has neither text nor aria-label`);
  });
  const copyButtons = buttons.filter((b) => 'data-copy' in b.attrs);
  check(copyButtons.length >= 2, `expected at least 2 [data-copy] buttons, found ${copyButtons.length}`);
  for (const b of copyButtons) {
    check(b.text === 'Copy', `[data-copy="${b.attrs['data-copy']}"] button must have visible text "Copy"`);
    check((b.attrs['aria-label'] ?? '').trim() !== '', `[data-copy="${b.attrs['data-copy']}"] button needs an aria-label`);
    const target = b.attrs['data-copy'].replace(/^#/, '');
    check(b.attrs['data-copy'].startsWith('#') && !!elementById(html, target), `[data-copy="${b.attrs['data-copy']}"] must point at an existing #id`);
  }
}

// hero install command
{
  check(pageText.includes(INSTALL_CMD), `the page must contain "${INSTALL_CMD}"`);
  const hero = elementById(html, 'top');
  const heroCmd = hero && collapse(textOf(hero.inner)).includes(INSTALL_CMD);
  check(!!heroCmd, 'the hero section must show the install command');
  check(!!hero && /\sdata-copy=/.test(hero.inner), 'the hero section must have a [data-copy] button');
}

// terminal: full static sequence, using the README's strings
{
  const term = elementById(html, 'terminal');
  const text = term ? textOf(term.inner) : '';
  for (const line of TERMINAL_LINES) {
    check(text.includes(line), `#terminal must contain: ${line}`);
    check(readme.includes(line), `README no longer contains the terminal string: ${line}`);
  }
}

// real captures: every <img> and <video> is a local file with a description and a
// size; videos are muted, have a poster (the finished state, shown with reduced
// motion) and an aria-label; and the page says they are real
{
  const imgs = openTags(html, 'img');
  const videos = openTags(html, 'video');
  check(imgs.length + videos.length >= 2, `expected the two feature captures, found ${imgs.length} <img> and ${videos.length} <video>`);
  for (const t of imgs) {
    const src = t.attrs.src ?? '';
    check(existsSync(join(siteDir, src)), `<img src="${src}"> must exist in docs/site`);
    check((t.attrs.alt ?? '').trim().length >= 20, `<img src="${src}"> needs a descriptive alt`);
    check(/^\d+$/.test(t.attrs.width ?? '') && /^\d+$/.test(t.attrs.height ?? ''), `<img src="${src}"> needs width and height (no layout shift)`);
  }
  // the hero film's files are checked (once, with their own message) in the hero block
  const film = (p) => p === FILM_POSTER || FILM_VIDEOS.includes(p);
  for (const t of videos) {
    const body = /^[\s\S]*?<\/video>/i.exec(html.slice(t.index))?.[0] ?? '';
    const sources = t.attrs.src !== undefined ? [t.attrs.src] : openTags(body, 'source').map((s) => s.attrs.src ?? '');
    const src = sources.join(', ');
    const poster = t.attrs.poster ?? '';
    check(sources.length > 0 && sources.every((p) => p !== ''), `<video> needs a src or <source src> children`);
    for (const p of sources) if (!film(p)) check(existsSync(join(siteDir, p)), `<video src="${p}"> must exist in docs/site`);
    check(poster !== '' && (film(poster) || existsSync(join(siteDir, poster))), `<video src="${src}"> needs a local poster`);
    check(!('autoplay' in t.attrs), `<video src="${src}"> must not autoplay (site.js starts playback in view, never with reduced motion)`);
    check('muted' in t.attrs && 'playsinline' in t.attrs, `<video src="${src}"> must be muted and playsinline`);
    check((t.attrs['aria-label'] ?? '').trim().length >= 20, `<video src="${src}"> needs a descriptive aria-label`);
    check(/^\d+$/.test(t.attrs.width ?? '') && /^\d+$/.test(t.attrs.height ?? ''), `<video src="${src}"> needs width and height (no layout shift)`);
  }
  check(/10 December 2026/.test(collapse(textOf(elementById(html, 'feature-tabs')?.inner ?? ''))), 'the feature captures (#feature-tabs) must be dated 10 December 2026');
  check(!/hero-scene|two cursors|Illustration:/i.test(raw), 'the old cursor illustration must stay removed');
}

const sameKeys = (o, keys) => !!o && typeof o === 'object' && !Array.isArray(o) && JSON.stringify(Object.keys(o).sort()) === JSON.stringify([...keys].sort());
const gen = join(root, 'scripts', 'build-hero-replay.mjs');
let generator = null;
check(existsSync(gen), 'scripts/build-hero-replay.mjs is missing');
if (existsSync(gen)) {
  try { generator = await import(gen); } catch (e) { check(false, `scripts/build-hero-replay.mjs failed to load: ${e.message}`); }
}
const generated = (start, end) => raw.split(start)[1]?.split(end)[0];

// hero: a film of a real Claude session. compose-hero.mjs writes the two video
// files, the poster and img/hero-take.json ({ durationMs, speed, startedAt, width,
// height }); the figure is written from it and from hero-take.transcript.json (the
// take's calls) by scripts/build-hero-replay.mjs. The video is muted, inline, not
// preloaded and has no autoplay attribute: site.js plays it while it is in view,
// never with reduced motion or Save-Data; without script the native controls stay.
{
  const shots = elementById(html, 'hero-shots');
  const shotsHtml = shots ? shots.inner : '';
  const missing = [...FILM_VIDEOS, FILM_POSTER, FILM_JSON].filter((p) => !existsSync(join(siteDir, p)));
  check(missing.length === 0, `${FILM_MISSING} (no ${missing.map((p) => `docs/site/${p}`).join(', ')})`);

  let take = null;
  if (existsSync(join(siteDir, FILM_JSON))) {
    try { take = JSON.parse(readFileSync(join(siteDir, FILM_JSON), 'utf8')); } catch (e) { check(false, `${FILM_JSON} does not parse: ${e.message}`); }
  }
  if (take) {
    check(sameKeys(take, FILM_JSON_KEYS), `${FILM_JSON} must be exactly { ${FILM_JSON_KEYS.join(', ')} }`);
    check(Number.isFinite(take.durationMs) && take.durationMs > 0, `${FILM_JSON} durationMs must be a positive number of milliseconds`);
    check(typeof take.startedAt === 'string' && !Number.isNaN(Date.parse(take.startedAt)), `${FILM_JSON} startedAt must be an ISO date-time (the caption's date comes from it)`);
    check(Number.isInteger(take.width) && take.width > 0 && Number.isInteger(take.height) && take.height > 0, `${FILM_JSON} width and height must be positive integers (the video's size in pixels)`);
    try {
      const { computeSpeed } = await import(join(root, 'scripts', 'compose-hero.mjs'));
      const want = Number.isFinite(take.durationMs) ? computeSpeed(take.durationMs).speed : NaN;
      check(take.speed === want, `${FILM_JSON} speed must be ${want} for a ${take.durationMs} ms take (real time up to 45 s, else about 30 s)`);
    } catch (e) {
      check(false, `scripts/compose-hero.mjs failed to load: ${e.message}`);
    }
  }
  for (const p of FILM_VIDEOS) {
    if (existsSync(join(siteDir, p))) {
      const size = statSync(join(siteDir, p)).size;
      check(size <= FILM_VIDEO_MAX, `docs/site/${p} is ${size} bytes; must be at most ${FILM_VIDEO_MAX}`);
    }
  }
  if (existsSync(join(siteDir, FILM_POSTER))) {
    const size = statSync(join(siteDir, FILM_POSTER)).size;
    check(size <= FILM_POSTER_MAX, `docs/site/${FILM_POSTER} is ${size} bytes; must be at most ${FILM_POSTER_MAX}`);
  }

  const videos = openTags(shotsHtml, 'video');
  check(videos.length === 1, `#hero-shots must hold exactly one <video> (the film), found ${videos.length}`);
  const v = videos[0];
  if (v) {
    const a = v.attrs;
    check(a.preload === 'none', 'the hero <video> must have preload="none"');
    check(!('autoplay' in a), 'the hero <video> must not have an autoplay attribute (site.js starts playback)');
    check(a.poster === FILM_POSTER, `the hero <video> poster must be ${FILM_POSTER}`);
    check('muted' in a && 'playsinline' in a, 'the hero <video> must be muted and playsinline');
    check('controls' in a, 'the hero <video> must keep native controls in the HTML (site.js swaps them for the Pause button)');
    if (take) check(a.width === String(take.width) && a.height === String(take.height), `the hero <video> must be width="${take.width}" height="${take.height}" (from ${FILM_JSON})`);
    check(a.src === undefined, 'the hero <video> takes its files from <source> children, not src');
    const body = /^[\s\S]*?<\/video>/i.exec(shotsHtml.slice(v.index))?.[0] ?? '';
    const sources = openTags(body, 'source').map((t) => [t.attrs.src, t.attrs.type]);
    const want = [['img/hero-take.webm', 'video/webm'], ['img/hero-take.mp4', 'video/mp4']];
    check(JSON.stringify(sources) === JSON.stringify(want), 'the hero <video> needs <source src="img/hero-take.webm" type="video/webm"> then <source src="img/hero-take.mp4" type="video/mp4">');
    check((a['aria-label'] ?? '').trim().length >= 20, 'the hero <video> needs a descriptive aria-label');
  }

  const cap = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/.exec(shotsHtml);
  const text = cap ? collapse(textOf(cap[1])) : '';
  const bracket = FILM_BRACKET.exec(text);
  const filmed = take && typeof take.startedAt === 'string' && !Number.isNaN(Date.parse(take.startedAt)) ? FILM_CAPTION_ON(utcDay(take.startedAt)) : null;
  if (filmed) {
    const exact = text === filmed || (!!bracket && text === filmed + bracket[0]);
    check(exact, `the hero caption must read exactly: ${filmed} (followed by " [N× speed.]" only when the take was sped up)`);
  } else check(false, `the hero caption's date needs ${FILM_JSON} startedAt`);
  if (filmed && Number.isFinite(take.speed)) {
    const want = take.speed > 1 ? `${filmed} [${take.speed.toFixed(1)}× speed.]` : filmed;
    check(text === want, `the hero caption must match ${FILM_JSON} (speed ${take.speed}): ${want}`);
  }

  // the text alternative (WCAG 1.2.1): every call of the take, in order, with its time in the film
  let calls = null;
  if (existsSync(join(siteDir, FILM_CALLS))) {
    try { calls = JSON.parse(readFileSync(join(siteDir, FILM_CALLS), 'utf8')); } catch (e) { check(false, `${FILM_CALLS} does not parse: ${e.message}`); }
  } else check(false, `docs/site/${FILM_CALLS} is missing (the take's calls, for the film's text alternative)`);
  if (calls) {
    check(sameKeys(calls, ['startedAt', 'filmStartMs', 'filmEndMs', 'calls']), `${FILM_CALLS} must be exactly { startedAt, filmStartMs, filmEndMs, calls }`);
    check(Number.isFinite(calls.filmStartMs) && Number.isFinite(calls.filmEndMs) && calls.filmEndMs > calls.filmStartMs, `${FILM_CALLS} needs filmStartMs < filmEndMs`);
    check(Array.isArray(calls.calls) && calls.calls.length > 0 && calls.calls.every((c) => Number.isFinite(c.ms) && typeof c.tool === 'string' && typeof c.summary === 'string'), `${FILM_CALLS} calls must be [{ ms, tool, summary }]`);
    check(!take || calls.startedAt === take.startedAt, `${FILM_CALLS} startedAt must match ${FILM_JSON} (same take)`);
  }
  const det = /<details\b[^>]*>([\s\S]*?)<\/details>/.exec(shotsHtml);
  const detSummary = det ? /<summary\b[^>]*>([\s\S]*?)<\/summary>/.exec(det[1]) : null;
  check(!!detSummary && collapse(textOf(detSummary[1])) === FILM_CALLS_SUMMARY, `#hero-shots needs a <details> with the summary "${FILM_CALLS_SUMMARY}"`);
  check(!!det && det.index > shotsHtml.indexOf('</video>') && det.index < shotsHtml.search(/<figcaption\b/), 'the film\'s <details> must come right under the video, before the caption');
  if (det && calls && Array.isArray(calls.calls)) {
    const items = [...det[1].matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => collapse(textOf(m[1])));
    const tools = items.map((t) => /^\d\d:\d\d (\S+) — /.exec(t)?.[1]);
    check(JSON.stringify(tools) === JSON.stringify(calls.calls.map((c) => c.tool)), `the film's <details> must list every call's tool in order as "mm:ss tool — summary" (${calls.calls.length} calls in ${FILM_CALLS}, found ${items.length})`);
  }
  check(/<button\b[^>]*\sclass="vid-toggle"[^>]*>\s*Pause\s*<\/button>/.test(shotsHtml), 'the hero needs a .vid-toggle Pause button');
  check(!/\sdata-step=/.test(shotsHtml), 'the step-by-step transcript must not be inside the hero');

  if (generator) {
    const block = generated(generator.FILM_START, generator.FILM_END);
    check(block !== undefined, `index.html needs the ${generator.FILM_START} ... ${generator.FILM_END} block`);
    check(block !== undefined && block === generator.renderHeroFilm(take, calls), 'the hero film markup is stale: run node scripts/build-hero-replay.mjs');
  }
}

// step by step: a static transcript of a real recorded run, under the hero.
// replay.json is the only source of what it shows; the markup is generated from it
// by scripts/build-hero-replay.mjs. Nothing animates it: no player, no cursor.
{
  const jsonPath = join(siteDir, 'replay.json');
  let data = null;
  check(existsSync(jsonPath), 'docs/site/replay.json is missing');
  if (existsSync(jsonPath)) {
    try { data = JSON.parse(readFileSync(jsonPath, 'utf8')); } catch (e) { check(false, `docs/site/replay.json does not parse: ${e.message}`); }
  }
  const AGENT_IDS = ['agent-1', 'agent-2', 'agent-3'];
  if (data) {
    check(sameKeys(data, ['recorded', 'client', 'prompt', 'agents', 'steps']), `replay.json must have exactly the keys recorded, client, prompt, agents, steps (found ${Object.keys(data).join(', ')})`);
    check(data.recorded === '2026-12-10', 'replay.json "recorded" must be 2026-12-10');
    // the page's copy comes from the generator, so "client" only has to say something
    check(typeof data.client === 'string' && data.client.trim() !== '', 'replay.json "client" must be a non-empty string');
    check(typeof data.prompt === 'string' && data.prompt.trim() !== '', 'replay.json "prompt" must be a non-empty string');
    const agents = Array.isArray(data.agents) ? data.agents : [];
    check(JSON.stringify(agents.map((a) => a?.id)) === JSON.stringify(AGENT_IDS), `replay.json agents must be ${AGENT_IDS.join(', ')}`);
    check(agents.every((a) => sameKeys(a, ['id', 'page']) && /^https:\/\//.test(a.page)), 'every replay.json agent must be exactly { id, page } with an https page');
    const steps = Array.isArray(data.steps) ? data.steps : [];
    check(steps.length > 0, 'replay.json must hold steps');
    steps.forEach((s, i) => {
      check(sameKeys(s, ['agent', 'tool', 'args', 'startMs', 'endMs', 'output']), `replay.json step ${i} must have exactly the keys agent, tool, args, startMs, endMs, output`);
      check([...AGENT_IDS, 'writer'].includes(s?.agent), `replay.json step ${i} has an unknown agent "${s?.agent}"`);
      check(typeof s?.tool === 'string' && /^[a-z_]+$/.test(s.tool), `replay.json step ${i} needs a tool name`);
      check(!!s?.args && typeof s.args === 'object' && !Array.isArray(s.args), `replay.json step ${i} args must be an object`);
      check(Number.isFinite(s?.startMs) && Number.isFinite(s?.endMs) && s.startMs >= 0 && s.endMs >= s.startMs, `replay.json step ${i} needs startMs <= endMs`);
      check(typeof s?.output === 'string' && s.output.length <= 400, `replay.json step ${i} output must be a string of at most 400 characters`);
    });
  }

  // the player is gone: no inlined schedule data, no timing script
  check(!/\sid="replay-data"/.test(raw), 'the page must not inline #replay-data (the transcript is static)');
  check(!openTags(html, 'script').some((t) => t.attrs.src === 'replay-timing.js') && !existsSync(join(siteDir, 'replay-timing.js')), 'replay-timing.js must be gone (the transcript is static)');

  const section = elementById(html, 'steps');
  const shots = elementById(html, 'transcript');
  const shotsHtml = shots ? shots.inner : '';
  check(!!section && /\sid="transcript"/.test(section.inner), 'the transcript (#transcript) must sit in the #steps section');
  const h2 = section ? /<h2\b[^>]*>([\s\S]*?)<\/h2>/.exec(section.inner) : null;
  check(!!h2 && collapse(textOf(h2[1])) === 'Step by step', 'the #steps heading must read "Step by step"');
  check(!/<video\b/i.test(shotsHtml), 'the transcript (#transcript) must not hold a <video>');
  const cap = /<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/.exec(shotsHtml);
  check(!!cap && collapse(textOf(cap[1])) === REPLAY_CAPTION, `the transcript caption must read exactly: ${REPLAY_CAPTION}`);
  const link = /<a\b[^>]*href="replay\.json"[^>]*>([\s\S]*?)<\/a>/.exec(shotsHtml);
  check(!!link && collapse(textOf(link[1])) === REPLAY_LINK, `the transcript must link "${REPLAY_LINK}" to replay.json`);
  // the calls were driven by a script, not typed by a model: the first line is labelled "task", never "prompt"
  check(/<span class="rp-label">task<\/span>/.test(shotsHtml), 'the transcript must label its task line "task"');
  check(!/>\s*prompt\s*</i.test(shotsHtml) && !/T3 Code/.test(textOf(shotsHtml)), 'the transcript must not say "prompt" or "T3 Code" (its calls were driven by scripts/record-hero-replay.mjs)');
  check(!/\sdata-(replay-toggle|cursor)\b|\sclass="[^"]*\bis-pending\b/.test(shotsHtml), 'the transcript must be static: no [data-replay-toggle], [data-cursor] or .is-pending');

  if (data && Array.isArray(data.steps)) {
    // every step rendered, in its own [data-step] element, with its tool name and real duration
    const rows = elementsWithAttr(shotsHtml, 'data-step');
    check(rows.length === data.steps.length, `#transcript needs one [data-step] per replay.json step (${data.steps.length}), found ${rows.length}`);
    data.steps.forEach((s, i) => {
      const row = rows.find((r) => r.attrs['data-step'] === String(i));
      const text = row ? collapse(textOf(row.inner)) : '';
      check(!!row && text.includes(s.tool), `[data-step="${i}"] must show the tool name ${s.tool}`);
      check(!!row && text.includes(replayDuration(s)), `[data-step="${i}"] must show its real duration ${replayDuration(s)}`);
    });
    const chips = elementsWithAttr(shotsHtml, 'data-chip').map((c) => c.attrs['data-chip']);
    check(JSON.stringify(chips) === JSON.stringify(AGENT_IDS), `#transcript needs a [data-chip] per agent (${AGENT_IDS.join(', ')}), found ${chips.join(', ') || 'none'}`);
    const typed = data.steps.find((s) => s.tool === 'set_value');
    const note = elementsWithAttr(shotsHtml, 'data-note')[0];
    check(!!typed && !!note && decode(note.inner.replace(/<[^>]*>/g, '')) === typed.args.value, '[data-note] must hold the note text the writer set, as static content');
  }

  // the markup is exactly what the generator makes from replay.json
  if (generator && data) {
    const block = generated(generator.MARK_START, generator.MARK_END);
    check(block !== undefined, `index.html needs the ${generator.MARK_START} ... ${generator.MARK_END} block`);
    check(block !== undefined && block === generator.renderHeroReplay(data), 'the step-by-step markup is stale: run node scripts/build-hero-replay.mjs');
  }
}

// terminal script
{
  const p = join(siteDir, 'site.js');
  const js = existsSync(p) ? readFileSync(p, 'utf8') : '';
  for (const name of ['initTerminal', 'initVideos']) {
    check(new RegExp(`function\\s+${name}\\s*\\(`).test(js), `site.js must define function ${name}`);
    check(new RegExp(`steps\\s*=\\s*\\[[^\\]]*\\b${name}\\b`).test(js), `site.js bootstrap must call ${name}`);
  }
  check(/IntersectionObserver/.test(js), 'site.js must use IntersectionObserver (reveals, counters and the terminal start on screen)');
  check(/prefers-reduced-motion/.test(js), 'site.js must respect prefers-reduced-motion');
}

// tool filter and grid
{
  const filter = elementById(html, 'tool-filter');
  const buttons = filter ? [...filter.inner.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/gi)].map((m) => ({
    attrs: parseAttrs(m[0].slice(0, m[0].indexOf('>') + 1)),
    text: collapse(textOf(m[0])),
  })) : [];
  const want = ['All', ...AREAS];
  check(
    JSON.stringify(buttons.map((b) => b.attrs['data-area'])) === JSON.stringify(want),
    `#tool-filter buttons must have data-area ${want.join(', ')} in order (found ${buttons.map((b) => b.attrs['data-area']).join(', ')})`,
  );
  check(buttons.every((b) => b.text === b.attrs['data-area']), '#tool-filter button text must equal its data-area');

  const grid = elementById(html, 'tool-grid');
  const chips = grid
    ? [...grid.inner.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => ({
        attrs: parseAttrs(m[0].slice(0, m[0].indexOf('>') + 1)),
        name: collapse(textOf(m[1])),
      }))
    : [];
  check(chips.length === 56, `#tool-grid must hold exactly 56 chips, found ${chips.length}`);
  check(chips.every((c) => /\bchip\b/.test(c.attrs.class ?? '')), 'every #tool-grid <li> needs class "chip"');
  check(chips.every((c) => AREAS.includes(c.attrs['data-area'])), `every chip needs data-area in ${AREAS.join('|')}`);

  const expected = readmeTools(readme);
  check(expected !== null && expected.length === 56, `README's "## Tools (56)" table must list 56 tools (found ${expected?.length ?? 'no table'})`);
  if (expected) {
    const got = chips.map((c) => `${c.attrs['data-area']}:${c.name}`);
    const want2 = expected.map((t) => `${t.area}:${t.name}`);
    check(
      JSON.stringify(got) === JSON.stringify(want2),
      `chips differ from the README tools table (missing: ${want2.filter((x) => !got.includes(x)).join(', ') || 'none'}; extra: ${got.filter((x) => !want2.includes(x)).join(', ') || 'none'}; or order differs)`,
    );
  }
}

// install tabs: plain buttons and stacked panels in the static HTML (the tab
// semantics are added by site.js), each panel a <pre> with the README registration
{
  const tabs = elementById(html, 'install-tabs');
  const inner = tabs ? tabs.inner : '';
  check(!!tabs, '#install-tabs is missing');
  const staticTabs = inner.replace(/<pre\b[^>]*>/g, '<pre>'); // the <pre> scroll regions legitimately carry role="group"
  check(!/\b(role|aria-selected|aria-controls|aria-labelledby)=|tabindex=["']?-1/.test(staticTabs), '#install-tabs static HTML must not carry role, aria-selected, aria-controls, aria-labelledby or tabindex="-1" (the buttons do nothing without script; site.js adds them)');
  check(/class="tab-list"/.test(inner), '#install-tabs needs a .tab-list container');
  const tabButtons = [...inner.matchAll(/<button\b[^>]*type="button"[^>]*>([\s\S]*?)<\/button>/gi)]
    .filter((m) => !/data-copy=/.test(m[0]))
    .map((m) => collapse(textOf(m[1])));
  check(JSON.stringify(tabButtons) === JSON.stringify(['Claude Code', 'Codex', 'Cursor']), `#install-tabs needs plain tab buttons Claude Code, Codex, Cursor (found ${tabButtons.join(', ')})`);
  const panels = [...inner.matchAll(/<div\b[^>]*class="tab-panel"[^>]*>/g)];
  check(panels.length === 3, `#install-tabs needs 3 .tab-panel panels, found ${panels.length}`);
  check(panels.every((m) => !/\shidden\b/.test(m[0])), '#install-tabs panels must not be hidden in the static HTML (all three show without script)');
  check(/data-panel="panel-claude"/.test(inner) && /data-panel="panel-codex"/.test(inner) && /data-panel="panel-cursor"/.test(inner), 'each tab button needs a data-panel naming its panel');
  const pres = [...inner.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi)].map((m) => textOf(m[1]));
  check(pres.length === 3, `#install-tabs needs 3 <pre> blocks, found ${pres.length}`);
  check(pres[0]?.includes(INSTALL_CMD), 'Claude Code panel must hold the claude mcp add command');
  check(/\[mcp_servers\.deskhand\][\s\S]*command = "npx"[\s\S]*args = \["-y", "deskhand-mcp"\]/.test(pres[1] ?? ''), 'Codex panel must hold the [mcp_servers.deskhand] snippet that runs npx -y deskhand-mcp');
  check(/"mcpServers"[\s\S]*"deskhand"[\s\S]*"command": "npx"[\s\S]*"args": \["-y", "deskhand-mcp"\]/.test(pres[2] ?? ''), 'Cursor panel must hold the mcpServers snippet that runs npx -y deskhand-mcp');
}

// feature explorer: the same no-script contract as the install tabs. Plain buttons
// and stacked panels in the static HTML, none hidden; site.js adds the semantics.
{
  const ex = elementById(html, 'feature-tabs');
  const inner = ex ? ex.inner : '';
  check(!!ex, '#feature-tabs is missing');
  check(!/\b(role|aria-selected|aria-controls|aria-labelledby)=|tabindex=["']?-1/.test(inner.replace(/<div class="policy" role="group"/g, '<div class="policy"')), '#feature-tabs static HTML must not carry role, aria-selected, aria-controls, aria-labelledby or tabindex="-1" (site.js adds them)');
  check(/class="tab-list"/.test(inner), '#feature-tabs needs a .tab-list container');
  const buttons = [...inner.matchAll(/<button\b[^>]*data-panel="([^"]+)"[^>]*>/g)].map((m) => m[1]);
  check(buttons.length === 3, `#feature-tabs needs 3 tab buttons with data-panel, found ${buttons.length}`);
  for (const id of buttons) {
    const open = new RegExp(`<div\\b[^>]*\\sid="${id}"[^>]*>`).exec(inner);
    check(!!open && /class="tab-panel\b/.test(open[0]), `#feature-tabs panel #${id} must exist inside the explorer with class "tab-panel"`);
    check(!!open && !/\shidden\b/.test(open[0]), `#feature-tabs panel #${id} must not be hidden in the static HTML`);
  }
}

// install snippets: pasted in sequence they must work from the repo root
{
  const pre = (id) => {
    const el = elementById(html, id);
    return el ? textOf(el.inner) : '';
  };
  check(pre('cmd-build-macos').includes('(cd macos && swift build -c release)'), 'the macOS build must run in a subshell: (cd macos && swift build -c release)');
  check(pre('cmd-build-rust').includes('(cd windows-linux && cargo build --release)'), 'the Rust build must run in a subshell: (cd windows-linux && cargo build --release)');
  check(!/^cd\s/m.test(pre('cmd-build-macos') + pre('cmd-build-rust')), 'build snippets must not change the shell directory (use a subshell)');
  check(pre('cmd-permissions').includes('macos/.build/release/deskhand doctor'), 'the permissions snippet must use macos/.build/release/deskhand paths from the repo root');
  check(pre('cmd-permissions-npx').includes('npx -y deskhand-mcp doctor'), 'the npx permissions snippet must run npx -y deskhand-mcp doctor');
  check(pre('cmd-claude-built').includes(BUILT_CMD), 'the build-from-source registration must hold the path-based claude mcp add command');
  check(readme.includes('cd macos && swift build -c release') && readme.includes('cd windows-linux && cargo build --release'), 'README no longer has the build commands this page wraps in subshells');
}

// keyboard-reachable, labelled scroll regions: the terminal and every command block that can scroll
{
  const scrollers = [...html.matchAll(/<pre\b[^>]*>/g)]
    .map((m) => parseAttrs(m[0]))
    .filter((a) => a.id === 'terminal' || (a.id ?? '').startsWith('cmd-'));
  check(scrollers.length >= 7, `expected #terminal and 6 cmd-* blocks, found ${scrollers.length}`);
  for (const a of scrollers) {
    check(a.tabindex === '0' && a.role === 'group' && /scrollable/.test(a['aria-label'] ?? ''), `<pre id="${a.id}"> must have tabindex="0", role="group" and an aria-label that says "scrollable"`);
  }
  check(!/aria-live|aria-busy/.test(elementById(html, 'terminal')?.inner ?? '') && !/<pre\b[^>]*id="terminal"[^>]*(aria-live|aria-busy)/.test(html), '#terminal must not be a live region (the replay must not re-announce)');
}

// the honest limits: the page's wording is pinned, and so is the README's
{
  const flat = (t) => collapse(t.replace(/`/g, '').replace(/\*\*/g, ''));
  const limits = elementById(html, 'limits');
  const limitsText = limits ? collapse(textOf(limits.inner)) : '';
  check(!!limits, '#limits is missing');
  const known = readme.split(/^## Known problems[ \t]*$/m)[1];
  check(!!known, 'README has no "## Known problems" section');
  const knownText = known ? flat(known.split(/^## /m)[0]) : '';
  // Each known problem: its heading as the page shows it, plus a phrase from its body.
  const PROBLEMS = [
    ['Zen page content through desktop tools', 'returns error: unsupported:'],
    ['Coordinate clicks without app', null],
  ];
  for (const [heading, phrase] of PROBLEMS) {
    check(limitsText.includes(heading), `#limits must show the known problem "${heading}"`);
    check(knownText.includes(heading), `README "Known problems" no longer has "${heading}"`);
    if (phrase) {
      check(limitsText.includes(phrase), `#limits must say: ${phrase}`);
      check(knownText.includes(phrase), `README "Known problems" no longer says: ${phrase}`);
    }
  }
  for (const phrase of ['Not verified', 'Windows and Linux', 'Honest limits']) {
    check(limitsText.includes(phrase), `#limits must contain "${phrase}"`);
  }
  // The Windows/Linux limit, with the README's own qualifiers and nothing stronger.
  const WL = [
    'how well it works alongside you there is unverified',
    'Windows UI Automation patterns avoid the pointer where they apply, and that Linux pointer input moves the real pointer',
  ];
  const readmeFlat = flat(readme);
  for (const phrase of WL) {
    check(limitsText.includes(phrase), `#limits must say: ${phrase}`);
    check(readmeFlat.includes(phrase), `README no longer says: ${phrase}`);
  }

  // measurements: exactly the three numbers, and the list of what was not measured
  const counts = elementsWithAttr(html, 'data-count').map((e) => e.attrs['data-count']);
  check(JSON.stringify([...counts].sort()) === JSON.stringify([...NUMBERS].sort()), `the data-count values must be exactly ${NUMBERS.join(', ')} (found ${counts.join(', ') || 'none'})`);
  const nm = /<div class="not-measured">([\s\S]*?)<\/div>/.exec(html);
  const nmText = nm ? collapse(textOf(nm[1])) : '';
  check(!!nm && /<h3>\s*Not measured\s*<\/h3>/.test(nm[1]), 'the "Not measured" list is missing');
  check((nm?.[1].match(/<li\b/g) ?? []).length >= 5, 'the "Not measured" list must keep its five entries');
  for (const phrase of ['Chrome browser tools', 'Windows', 'Linux', 'Finder benchmark']) {
    check(nmText.includes(phrase), `the "Not measured" list must mention ${phrase}`);
  }

  // credits: who this is built on and under what license
  const credits = elementById(html, 'credits');
  const creditsHtml = credits ? credits.inner : '';
  const creditsText = collapse(textOf(creditsHtml));
  check(/href="[^"]*munim-computer-use"/.test(creditsHtml), 'the footer must link to munim-computer-use');
  check(creditsText.includes('Apache'), 'the footer must name the Apache license');
  check(creditsText.includes('arc-cua'), 'the footer must credit arc-cua');

  // links to this project's repository use the real repo name
  const mine = openTags(html, 'a').map((t) => t.attrs.href).filter((h) => h && h.includes('github.com/all3n2601/'));
  check(mine.length > 0, 'expected links to github.com/all3n2601/deskhand-mcp');
  const wrong = mine.filter((h) => !/^https:\/\/github\.com\/all3n2601\/deskhand-mcp(?:[/#?]|$)/.test(h));
  check(wrong.length === 0, `repository links must use deskhand-mcp, not: ${wrong.join(', ')}`);

  // the npm warning, the placeholder note and the quoted-results heading
  check(/package on npm is an unrelated project/i.test(pageText), 'the install copy must say the deskhand package on npm is an unrelated project');
  // the published state: where it is available, and what is not
  const avail = elementById(html, 'availability');
  const availText = avail ? collapse(textOf(avail.inner)) : '';
  check(!!avail, '#availability is missing');
  check(/https:\/\/www\.npmjs\.com\/package\/deskhand-mcp"/.test(avail?.inner ?? ''), '#availability must link to the deskhand-mcp npm page');
  check(availText.includes('io.github.all3n2601/deskhand-mcp'), '#availability must name the MCP Registry entry io.github.all3n2601/deskhand-mcp');
  check(/releases\/latest"/.test(avail?.inner ?? ''), '#availability must link to the latest release');
  check(/Not available[\s\S]*notarized[\s\S]*Chrome Web Store/.test(availText), '#availability must say what is not available (notarized build, Chrome Web Store)');
  const published = JSON.parse(readFileSync(join(root, 'npm', 'package.json'), 'utf8')).version;
  check(availText.includes(`v${published}`) && collapse(textOf(elementById(html, 'top')?.inner ?? '')).includes(`v${published}`), `the hero status and #availability must name the npm package version v${published}`);
  check(!/Temporary add-on|does not exist yet/i.test(pageText), 'the page must not say the signed Zen add-on does not exist');
  const hero = elementById(html, 'top');
  check(!!hero && collapse(textOf(hero.inner)).includes('downloads the release binary for your platform'), 'the hero must say the first run downloads the release binary for the platform');
  const live = elementById(html, 'live');
  const liveH2 = live ? /<h2\b[^>]*>([\s\S]*?)<\/h2>/.exec(live.inner) : null;
  check(!!liveH2 && collapse(textOf(liveH2[1])) === 'Tool results, quoted from the README', 'the #live heading must read "Tool results, quoted from the README"');
}

// size, and the files later tasks add
{
  // the page's own weight: everything except the two hero video files, which are
  // budgeted on their own (FILM_VIDEO_MAX each). preload="none" keeps them out of the
  // HTML's load, but they are not "load only on play": site.js plays the film while
  // it is in view (on load, for the hero) unless reduced motion or Save-Data is on.
  const films = FILM_VIDEOS.map((p) => join(siteDir, p)).filter((p) => existsSync(p)).reduce((n, p) => n + statSync(p).size, 0);
  const size = dirSize(siteDir) - films;
  check(size <= MAX_BYTES, `docs/site without the hero video files is ${size} bytes; must be at most ${MAX_BYTES}`);
  for (const spec of OPTIONAL_FILES) {
    const p = join(siteDir, spec.file);
    if (!existsSync(p)) {
      check(!spec.mustExist, `docs/site/${spec.file} is required but missing`);
      continue;
    }
    const text = readFileSync(p, 'utf8');
    for (const [label, re] of spec.contains ?? []) check(re.test(text), `${spec.file} must contain ${label}`);
    const scrubbed = text.replace(SVG_NAMESPACE, '');
    for (const [label, re] of spec.forbid ?? []) check(!re.test(scrubbed), `${spec.file} must not contain ${label}`);
    const code = scrubbed.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [label, re] of spec.forbidCode ?? []) check(!re.test(code), `${spec.file} must not contain ${label}`);
    if (spec.syntax) {
      const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' });
      check(r.status === 0, `node --check ${spec.file} failed: ${(r.stderr || '').split('\n')[0]}`);
    }
  }
}

finish();
