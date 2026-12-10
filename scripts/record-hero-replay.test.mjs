import assert from "node:assert/strict";
import net from "node:net";
import {
  AGENTS, CLIENT, LINK_INTENTS, RESTORED_MESSAGE, TASK,
  appWindows, appleScriptString, assertNoRestoredDocuments, assertNoUserName, chooseLink, clipWords,
  closeDocumentScript, createdDocumentName, documentNames, documentNamesScript, firstHeading, freePort,
  quitIfNoDocumentsScript, sanitise, textAreaIn, textEditCleanupPlan, withoutPublicSlug,
} from "./record-hero-replay.mjs";

const step = (output, extra = {}) => ({ agent: "agent-1", tool: "t", args: {}, startMs: 0, endMs: 1, output, ...extra });

// ---- sanitise ----
const long = sanitise(step("x".repeat(1000)));
assert.equal(long.output.length, 400);
assert.ok(long.output.endsWith("…"));
assert.equal(sanitise(step("short")).output, "short");
assert.equal(sanitise(step("see /Users/alice/x and /Users/alice/y")).output, "see ~/x and ~/y");
// focus: the line holding the id a later call acts on survives the cut, and focus is not kept
{
  const lines = ["TextEdit [com.apple.TextEdit] pid=1 frontmost=false windows=1", ...Array.from({ length: 40 }, (_, i) => `      [e${i + 4}] PopUpButton "Format ${i}"`), "      [e48] Button", "      [e49] Button"];
  const kept = sanitise(step(lines.join("\n"), { focus: "[e48] Button" }));
  assert.ok(kept.output.length <= 400, `focused output is ${kept.output.length} chars`);
  assert.ok(kept.output.startsWith("TextEdit [com.apple.TextEdit]"));
  assert.ok(kept.output.includes("\n…\n[e48] Button"));
  assert.ok(!("focus" in kept));
  // when the focus is already inside the first 400 characters it is a plain cut
  const early = sanitise(step(`[e3] Button\n${"y".repeat(800)}`, { focus: "[e3] Button" }));
  assert.equal(early.output, `[e3] Button\n${"y".repeat(800)}`.slice(0, 399) + "…");
  assert.ok(!("focus" in sanitise(step("short", { focus: "x" }))));
}

// ---- login check ----
assert.throws(() => assertNoUserName('{"a":"alice"}', "alice"), /transcript mentions the local user/);
assert.doesNotThrow(() => assertNoUserName('{"a":"bob"}', "alice"));
const check = (text) => assertNoUserName(withoutPublicSlug(text), "all3n2601");
assert.doesNotThrow(() => check('{"a":"https://github.com/all3n2601/deskhand-mcp","b":"all3n2601\\ndeskhand-mcp"}'));
assert.throws(() => check('{"a":"all3n2601/other"}'), /local user/);
assert.throws(() => check('{"a":"all3n2601"}'), /local user/);
assert.throws(() => check('{"a":"~/x all3n2601/deskhand-mcp all3n2601"}'), /local user/);

// ---- firstHeading: the three real page titles from docs/site/replay.json's browser_read outputs ----
const github = "GitHub - all3n2601/deskhand-mcp: Deskhand: background computer-use MCP server for macOS, Windows and Linux, with Chrome and Firefox (Zen) browser control. · GitHub  [https://github.com/all3n2601/deskhand-mcp]\n\n## README";
const mcp = "What is the Model Context Protocol (MCP)? - Model Context Protocol  [https://modelcontextprotocol.io/docs/2026-07-28/getting-started/intro]\n\n## Documentation Index";
const npm = "deskhand-mcp - npm  [https://www.npmjs.com/package/deskhand-mcp]\n\n⚠️";
assert.equal(firstHeading(github), "Deskhand: background computer-use MCP server for macOS, Windows and Linux, with…");
assert.ok(firstHeading(github).length <= 81);
assert.equal(firstHeading(mcp), "What is the Model Context Protocol (MCP)?");
assert.equal(firstHeading(npm), "deskhand-mcp");
for (const text of [github, mcp, npm]) assert.ok(!/^(github|npm)$/i.test(firstHeading(text)), "a site brand is never the line");
// without a usable title, the first non-generic heading
assert.equal(firstHeading("no title here\n## Navigation\n## Getting started"), "Getting started");
assert.equal(clipWords("short"), "short");
assert.equal(clipWords("a".repeat(100)), `${"a".repeat(80)}…`);

// ---- chooseLink: snapshot heads from the real run, plus the links each page has further down ----
const githubSnap = `scope: page; offset=0, limit=250, total=167
  [0] a "Homepage"
  [1] button "Products"
  [5] a "Pricing"
  [40] a "Code"
  [41] a "Issues"
  [60] a "package.json"
  [72] a "README"`;
const mcpSnap = `scope: page; offset=0, limit=250, total=52
  [0] a "MCP Contributor Discord"
  [1] button "Dismiss banner"
  [5] a "Blog"
  [6] a "GitHub"
  [7] a "Discord"
  [12] a "Introduction"
  [14] a "Architecture"
  [15] a "Quickstart"`;
const npmSnap = `scope: page; offset=0, limit=250, total=58
  [0] a "Learn how to prepare for the npm bypass 2FA token deprecation"
  [1] button "Close notification"
  [2] a "skip to content"  (scrolled out of view)
  [4] a "skip to sign in"  (scrolled out of view)
  [20] a "Readme"
  [21] a "Code Beta"
  [30] a "github.com/owner/deskhand-mcp"`;
assert.equal(chooseLink(githubSnap, LINK_INTENTS["agent-1"]), 72, "agent-1 follows README, not GitHub's Homepage");
assert.equal(chooseLink(githubSnap.replace('  [72] a "README"', ""), LINK_INTENTS["agent-1"]), 60, "then a file link");
assert.equal(chooseLink(githubSnap.replace(/\n.*(README|package\.json).*/g, ""), LINK_INTENTS["agent-1"]), 40, "then the Code tab");
assert.equal(chooseLink(mcpSnap, LINK_INTENTS["agent-2"]), 14, "agent-2 follows Architecture, not the Discord banner");
assert.equal(chooseLink(mcpSnap.replace('  [14] a "Architecture"', ""), LINK_INTENTS["agent-2"]), 15);
assert.equal(chooseLink(npmSnap, LINK_INTENTS["agent-3"]), 20, "agent-3 follows Readme, not the 2FA banner");
assert.equal(chooseLink(npmSnap.replace('  [20] a "Readme"', ""), LINK_INTENTS["agent-3"]), 30, "then the repository link");
// fallback: the first ordinary link, skipping banners and chat invites; else the first link; else none
assert.equal(chooseLink(mcpSnap.replace(/\n.*(Architecture|Quickstart).*/g, ""), LINK_INTENTS["agent-2"]), 5);
assert.equal(chooseLink('  [3] a "Discord"', []), 3);
assert.equal(chooseLink('  [1] button "Close"', []), undefined);
assert.deepEqual(Object.keys(LINK_INTENTS), AGENTS.map((a) => a.id));

// ---- TextEdit state: restored documents (from osascript's output), not windows ----
const restored = 'TextEdit [com.apple.TextEdit] pid=7 frontmost=false windows=2\n\n── window 0: "Untitled"\n  [e1] TextArea\n── window 1: "Notes for Tuesday"';
const withPanel = 'TextEdit [com.apple.TextEdit] pid=7 frontmost=false windows=2\nfilter: "TextArea" — 1 matching element\n\n── window 0: "Open"\n── window 1: "Untitled 2"\n      [e9] TextArea (focused)';
assert.deepEqual(appWindows(restored), { count: 2, titles: ["Untitled", "Notes for Tuesday"] });
// the launch check: an empty result proceeds (even with an Open panel window); any document aborts, named
assert.doesNotThrow(() => assertNoRestoredDocuments(""));
assert.doesNotThrow(() => assertNoRestoredDocuments("\n"));
assert.throws(() => assertNoRestoredDocuments("Untitled\nNotes for Tuesday"),
  (error) => error.message.startsWith(RESTORED_MESSAGE) && error.message.includes('"Untitled", "Notes for Tuesday"'));
assert.equal(RESTORED_MESSAGE, "TextEdit restored documents on launch; close or save them, quit TextEdit, then re-run");
assert.deepEqual(documentNames("Untitled 2\n"), ["Untitled 2"]);
// after File > New: exactly one document, the recorder's
assert.equal(createdDocumentName("Untitled 2"), "Untitled 2");
assert.throws(() => createdDocumentName("Untitled\nUntitled 2"), /exactly the one TextEdit document/);
assert.throws(() => createdDocumentName(""), /exactly the one TextEdit document/);
// the text area is taken from the recorder's own window, not the Open panel or another window
assert.equal(textAreaIn(withPanel, "Untitled 2"), "e9");
assert.equal(textAreaIn(restored, "Notes for Tuesday"), undefined);
assert.equal(textAreaIn(restored, "Untitled"), "e1");
{
  const list = documentNamesScript();
  assert.ok(list.startsWith('if application "TextEdit" is running then'), "never launches TextEdit");
  assert.ok(list.includes("return (name of every document) as text"));
  assert.ok(!/close|quit|activate|make|save|set (text|bounds|visible)/i.test(list.replace("set AppleScript's text item delimiters to linefeed", "")), "read-only");
}

// ---- AppleScript: escaped names, close only by name, quit only when empty, never launch TextEdit ----
assert.equal(appleScriptString("Untitled 2"), '"Untitled 2"');
assert.equal(appleScriptString('a "b" \\ c\nd'), '"a \\"b\\" \\\\ c\\nd"');
const close = closeDocumentScript('Draft "x"');
assert.ok(close.includes('close (every document whose name is "Draft \\"x\\"") saving no'));
assert.ok(close.startsWith('if application "TextEdit" is running then'), "never launches TextEdit to close a document");
assert.ok(!/close document 1|every document saving|repeat/.test(close), "never closes documents it didn't make");
const quit = quitIfNoDocumentsScript();
assert.ok(quit.startsWith('if application "TextEdit" is running then'));
assert.ok(/if \(count documents\) is 0 then\nquit\n/.test(quit));
assert.ok(quit.includes('return "left running"'));
assert.ok(!/saving no|close/.test(quit), "quitting never discards a document");

// ---- cleanup plan ----
assert.deepEqual(textEditCleanupPlan({ launched: false, leaveAlone: null, docName: null, docOpen: false }), []);
{
  const plan = textEditCleanupPlan({ launched: true, leaveAlone: "TextEdit restored windows on launch", docName: null, docOpen: false });
  assert.equal(plan.length, 1);
  assert.ok(!plan[0].script && /closed nothing/.test(plan[0].warn), "restored windows: no AppleScript at all");
}
{
  const plan = textEditCleanupPlan({ launched: true, leaveAlone: null, docName: "Untitled 2", docOpen: true });
  assert.deepEqual(plan.map((a) => a.script), [closeDocumentScript("Untitled 2"), quitIfNoDocumentsScript()]);
  assert.match(plan[1].ifLeftRunning, /left running/);
}
assert.deepEqual(textEditCleanupPlan({ launched: true, leaveAlone: null, docName: "Untitled 2", docOpen: false }).map((a) => a.script), [quitIfNoDocumentsScript()]);
{
  const plan = textEditCleanupPlan({ launched: true, leaveAlone: null, docName: null, docOpen: true });
  assert.match(plan[0].warn, /no known name/);
  assert.deepEqual(plan.filter((a) => a.script).map((a) => a.script), [quitIfNoDocumentsScript()]);
}

// ---- copy: what drove the calls ----
assert.equal(CLIENT, "scripts/record-hero-replay.mjs");
assert.ok(!/\b(prompt|LLM|model)\b/i.test(TASK) && /Deskhand clients/.test(TASK));

// ---- a free port: bindable, so the BiDi endpoint can't land on another browser ----
{
  const port = await freePort();
  assert.ok(Number.isInteger(port) && port > 0);
  await new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject).listen(port, "127.0.0.1", () => server.close(resolve));
  });
}

console.log("record-hero-replay tests passed");
