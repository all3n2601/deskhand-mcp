import assert from "node:assert/strict";
import { assertNoUserName, sanitise, withoutPublicSlug } from "./record-hero-replay.mjs";

const step = (output) => ({ agent: "agent-1", tool: "t", args: {}, startMs: 0, endMs: 1, output });

const long = sanitise(step("x".repeat(1000)));
assert.equal(long.output.length, 400);
assert.ok(long.output.endsWith("…"));
assert.equal(sanitise(step("short")).output, "short");
assert.equal(sanitise(step("see /Users/alice/x and /Users/alice/y")).output, "see ~/x and ~/y");
assert.throws(() => assertNoUserName('{"a":"alice"}', "alice"), /transcript mentions the local user/);
assert.doesNotThrow(() => assertNoUserName('{"a":"bob"}', "alice"));
const check = (text) => assertNoUserName(withoutPublicSlug(text), "all3n2601");
assert.doesNotThrow(() => check('{"a":"https://github.com/all3n2601/deskhand-mcp","b":"all3n2601\\ndeskhand-mcp"}'));
assert.throws(() => check('{"a":"all3n2601/other"}'), /local user/);
assert.throws(() => check('{"a":"all3n2601"}'), /local user/);
assert.throws(() => check('{"a":"~/x all3n2601/deskhand-mcp all3n2601"}'), /local user/);
console.log("record-hero-replay tests passed");
