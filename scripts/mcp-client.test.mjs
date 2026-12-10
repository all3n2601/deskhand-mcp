// The live-test MCP client against a fake server process: a request that times
// out is cancelled on the server, so an abandoned call does not keep running.
//
//   node scripts/mcp-client.test.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { McpServer } from "./mcp-client.mjs";

function fakeChild() {
  const child = new EventEmitter();
  child.written = [];
  child.stdin = { write: (line) => { child.written.push(JSON.parse(line)); return true; }, end() {} };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {};
  return child;
}

const child = fakeChild();
const server = new McpServer("unused", {}, () => child);

// A request that times out sends notifications/cancelled for its id.
await assert.rejects(server.request("tools/call", { name: "screenshot", arguments: {} }, 20), /timed out after 20 ms/);
const [call, cancel] = child.written;
assert.equal(call.method, "tools/call");
assert.deepEqual(cancel, {
  jsonrpc: "2.0",
  method: "notifications/cancelled",
  params: { requestId: call.id, reason: "timeout" },
});

// A request that is answered sends nothing more.
const answered = server.request("tools/list", {}, 1000);
const sent = child.written.at(-1);
child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { tools: [] } }) + "\n");
assert.deepEqual(await answered, { tools: [] });
await new Promise((resolve) => setTimeout(resolve, 30));
assert.equal(child.written.length, 3);
assert.ok(!child.written.slice(2).some((m) => m.method === "notifications/cancelled"));

server.close();
console.log("mcp-client tests passed");
