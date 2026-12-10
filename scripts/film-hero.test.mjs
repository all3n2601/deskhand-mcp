import assert from "node:assert/strict";
import { parseWindowList, captureTextEdit, inheritedComputerUse, parseTabList, titleOf, assembleFrames, captureTabs } from "./film-hero.mjs";

// parseWindowList: JSON lines -> {id, owner, title, layer, onscreen, w, h}; junk lines are ignored.
const out = [
  '{"id":12,"owner":"T3 Code (Beta)","title":"Thread","layer":0,"onscreen":true,"w":1400,"h":900}',
  "not json",
  "",
  '{"id":13,"owner":"TextEdit","title":"Untitled","layer":0,"onscreen":true,"w":600,"h":400}',
  '{"id":14,"owner":"TextEdit","title":"Menu","layer":25,"onscreen":true,"w":600,"h":20}',
  '{"id":15,"owner":"TextEdit","title":"","layer":0,"onscreen":false,"w":600,"h":400}',
  '{"id":"x"}',
].join("\n");
const windows = parseWindowList(out);
assert.equal(windows.length, 4);
assert.deepEqual(windows[0], { id: 12, owner: "T3 Code (Beta)", title: "Thread", layer: 0, onscreen: true, w: 1400, h: 900 });

// captureTextEdit: not running -> no call; errors/no image/throw -> null; success -> frame.
{
  const calls = [];
  const wrote = [];
  const mk = (reply) => ({ async call(name, args) { calls.push([name, args]); if (reply instanceof Error) throw reply; return reply; } });
  const opts = (running) => ({ running: () => running, elapsed: () => 7, write: async (f, b) => wrote.push([f, b.toString()]) });
  // not running, an error reply and an empty image are certain observations; a throw (timeout) is not
  assert.deepEqual(await captureTextEdit(mk({ isError: false, images: [{ data: "eA==" }] }), opts(false)), { ms: 7, frame: null, observed: true });
  assert.equal(calls.length, 0);
  assert.deepEqual(await captureTextEdit(mk({ isError: true, images: [], text: "no window" }), opts(true)), { ms: 7, frame: null, observed: true });
  assert.deepEqual(await captureTextEdit(mk({ isError: false, images: [] }), opts(true)), { ms: 7, frame: null, observed: true });
  assert.deepEqual(await captureTextEdit(mk(new Error("timed out")), opts(true)), { ms: 7, frame: null, observed: false });
  assert.deepEqual(await captureTextEdit(mk({ isError: false, images: [{ data: Buffer.from("png").toString("base64") }] }), opts(true)), { ms: 7, frame: { ms: 7, file: "textedit/7.png" }, observed: true });
  assert.deepEqual(calls.at(-1), ["screenshot", { app: "TextEdit", format: "png", max_width: 1400 }]);
  assert.deepEqual(wrote, [["textedit/7.png", "png"]]);
}

// COMPUTER_USE_* variables are all reported for stripping
assert.deepEqual(inheritedComputerUse({ PATH: "/x", COMPUTER_USE_BRIDGE_SOCKET: "s", COMPUTER_USE_PROFILE: "p", COMPUTER_USE_X: "1" }), ["COMPUTER_USE_BRIDGE_SOCKET", "COMPUTER_USE_PROFILE", "COMPUTER_USE_X"]);
assert.deepEqual(inheritedComputerUse({ PATH: "/x" }), []);
assert.equal(titleOf(windows, 12), "Thread");
assert.equal(titleOf(windows, 99), "");

assert.deepEqual(parseTabList("every Zen tab (1 tab):\n* tab_id=12  Example Domain  [https://example.com/]  (x)\n* = active"), [{ id: 12, url: "https://example.com/" }]);
assert.deepEqual(parseTabList("no tabs"), []);

// assembleFrames
const frames = assembleFrames({
  startedAt: "2026-12-10T10:00:00.000Z",
  t3: [{ ms: 0, file: "t3/0.png", title: "a" }],
  textedit: [],
  tabs: new Map([["7", [{ ms: 5, file: "tabs/7/5.png", url: "https://example.com/" }]]]),
});
assert.deepEqual(frames, {
  startedAt: "2026-12-10T10:00:00.000Z",
  t3: [{ ms: 0, file: "t3/0.png", title: "a" }],
  textedit: [],
  tabs: { 7: [{ ms: 5, file: "tabs/7/5.png", url: "https://example.com/" }] },
});

// captureTabs: a tab that closed between list and screenshot is skipped, the rest are kept.
const written = [];
const server = {
  async call(name, args) {
    if (name === "browser_list_tabs") {
      return { isError: false, text: "every Zen tab (3 tabs):\n  tab_id=1  A [b] page  [u1]  (agent's own tab)\n* tab_id=2  B  [u2]\n  tab_id=3  C  [u3]\n* = active" };
    }
    if (args.tab_id === 2) throw new Error("no such tab");
    if (args.tab_id === 3) return { isError: true, images: [], text: "tab closed" };
    return { isError: false, images: [{ type: "image", data: Buffer.from("png").toString("base64") }], text: "" };
  },
};
const got = await captureTabs(server, { elapsed: () => 42, write: async (rel, buf) => written.push([rel, buf.toString()]) });
assert.deepEqual(got, [{ tabId: "1", entry: { ms: 42, file: "tabs/1/42.png", url: "u1" } }]);
assert.deepEqual(written, [["tabs/1/42.png", "png"]]);

// list failing -> nothing, no throw
const none = await captureTabs({ async call() { throw new Error("boom"); } }, { elapsed: () => 1, write: async () => {} });
assert.deepEqual(none, []);
console.log("film-hero tests passed");

// captureTabs reports a successful list as an observation; a failed list is not one.
{
  const seen = [];
  const ok = { async call(name) { return name === "browser_list_tabs" ? { isError: false, text: "" } : { isError: true }; } };
  await captureTabs(ok, { elapsed: () => 5, write: async () => {}, observed: (ms) => seen.push(ms) });
  await captureTabs({ async call() { throw new Error("timed out"); } }, { elapsed: () => 6, write: async () => {}, observed: (ms) => seen.push(ms) });
  assert.deepEqual(seen, [5]);
}

// assembleFrames carries polls only when given
assert.deepEqual(assembleFrames({ startedAt: "s", t3: [], textedit: [], tabs: {}, polls: { textedit: [1], tabs: [2] } }).polls, { textedit: [1], tabs: [2] });
assert.equal("polls" in assembleFrames({ startedAt: "s", t3: [], textedit: [], tabs: {} }), false);
console.log("film-hero poll tests passed");
