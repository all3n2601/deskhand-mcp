import assert from "node:assert/strict";
import { mcpEntry, stopRefusal } from "./demo-env.mjs";

const entry = mcpEntry("/opt/dh/deskhand", "/tmp/dh-demo-x");
assert.equal(entry.command, "/opt/dh/deskhand");
assert.deepEqual(entry.args, []);
assert.deepEqual(entry.env, {
  COMPUTER_USE_SUPPORT_DIR: "/tmp/dh-demo-x",
  COMPUTER_USE_BROWSER: "1",
  COMPUTER_USE_AGENT_CURSOR: "0",
  COMPUTER_USE_USE_INDICATOR: "0",
  COMPUTER_USE_BACKGROUND_ONLY: "1",
});
// A relative binary is made absolute.
assert.ok(mcpEntry("macos/.build/release/deskhand", "/tmp/d").command.startsWith("/"));

// stopRefusal: only a dh-demo-* direct child of tmp with a matching demo-env.json.
const tmp = "/tmp/x";
const good = { supportDir: "/tmp/x/dh-demo-a" };
assert.equal(stopRefusal("/tmp/x/dh-demo-a", tmp, good), null);
assert.match(stopRefusal("/elsewhere/dh-demo-a", tmp, { supportDir: "/elsewhere/dh-demo-a" }), /direct child/);
assert.match(stopRefusal("/tmp/x/dh-demo-a/sub", tmp, { supportDir: "/tmp/x/dh-demo-a/sub" }), /direct child/);
assert.match(stopRefusal("/tmp/x/other", tmp, { supportDir: "/tmp/x/other" }), /dh-demo/);
assert.match(stopRefusal("/tmp/x/dh-demo-a", tmp, null), /no readable/);
assert.match(stopRefusal("/tmp/x/dh-demo-a", tmp, { supportDir: "/tmp/x/dh-demo-b" }), /different supportDir/);
console.log("demo-env tests passed");
