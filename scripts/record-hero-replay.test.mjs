import assert from "node:assert/strict";
import { assertNoUserName, sanitise } from "./record-hero-replay.mjs";

const step = (output) => ({ agent: "agent-1", tool: "t", args: {}, startMs: 0, endMs: 1, output });

const long = sanitise(step("x".repeat(1000)));
assert.equal(long.output.length, 400);
assert.ok(long.output.endsWith("…"));
assert.equal(sanitise(step("short")).output, "short");
assert.equal(sanitise(step("see /Users/alice/x and /Users/alice/y")).output, "see ~/x and ~/y");
assert.throws(() => assertNoUserName('{"a":"alice"}', "alice"), /transcript mentions the local user/);
assert.doesNotThrow(() => assertNoUserName('{"a":"bob"}', "alice"));
console.log("record-hero-replay tests passed");
