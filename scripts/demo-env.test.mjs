import assert from "node:assert/strict";
import { mcpEntry } from "./demo-env.mjs";

const entry = mcpEntry("/opt/dh/deskhand", "/tmp/dh-demo-x");
assert.equal(entry.command, "/opt/dh/deskhand");
assert.deepEqual(entry.args, []);
assert.deepEqual(entry.env, {
  COMPUTER_USE_SUPPORT_DIR: "/tmp/dh-demo-x",
  COMPUTER_USE_BROWSER: "1",
  COMPUTER_USE_AGENT_CURSOR: "0",
  COMPUTER_USE_USE_INDICATOR: "0",
});
// A relative binary is made absolute.
assert.ok(mcpEntry("macos/.build/release/deskhand", "/tmp/d").command.startsWith("/"));
console.log("demo-env tests passed");
