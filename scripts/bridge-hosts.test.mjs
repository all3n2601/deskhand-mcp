// Regression test: Chrome's extension opens one native host per name in
// NATIVE_HOSTS, and both reach the same bridge. The owner used to remember only
// the newest connection, so when that one dropped it reported "native host is
// not connected" while the older one was still alive.
//
//   node scripts/bridge-hosts.test.mjs [path/to/deskhand]
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const bin = process.argv[2] ?? "macos/.build/release/deskhand";
// Short path: unix socket paths are limited to ~104 bytes.
const dir = mkdtempSync(join(tmpdir(), "cu-hosts-"));
const profile = JSON.stringify({
  name: "hosts-test",
  envPrefix: "HOSTS_TEST_",
  supportDir: dir,
  bridgeSocket: join(dir, "b.sock"),
  nativeHostNames: ["com.example.hosts_test"],
  extensionIds: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
});
const rpcPath = join(dir, "b.sock.rpc");

const children = [];
const cleanup = () => {
  for (const child of children) child.kill();
  rmSync(dir, { recursive: true, force: true });
};
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  cleanup();
  process.exit(1);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const server = spawn(bin, ["--profile", profile], { stdio: ["pipe", "pipe", "ignore"] });
children.push(server);
server.stdin.write(
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "hosts-test", version: "1" } },
  }) + "\n",
);
for (let i = 0; i < 100 && !existsSync(rpcPath); i++) await sleep(100);
if (!existsSync(rpcPath)) fail("the server never bound its RPC socket");

// A stand-in for Chrome: it speaks native messaging (4-byte little-endian
// length, then JSON) on the host's stdio and answers every command with its own name.
function chrome(name) {
  const host = spawn(bin, ["native-host", "--profile", profile], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(host);
  // Killing a stand-in mid-reply must not take the test down with EPIPE.
  host.stdin.on("error", () => {});
  let buffer = Buffer.alloc(0);
  host.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
      const length = buffer.readUInt32LE(0);
      const message = JSON.parse(buffer.subarray(4, 4 + length).toString());
      buffer = buffer.subarray(4 + length);
      const body = Buffer.from(JSON.stringify({ id: message.id, ok: true, result: { host: name } }));
      const header = Buffer.alloc(4);
      header.writeUInt32LE(body.length, 0);
      host.stdin.write(Buffer.concat([header, body]));
    }
  });
  return host;
}

// One call through the RPC socket, the way a peer MCP server makes it.
function call(id) {
  return new Promise((resolve) => {
    const socket = net.createConnection(rpcPath);
    const timer = setTimeout(() => { socket.destroy(); resolve(null); }, 12000);
    let text = "";
    socket.on("data", (chunk) => {
      text += chunk;
      if (!text.includes("\n")) return;
      clearTimeout(timer);
      socket.destroy();
      resolve(JSON.parse(text.split("\n")[0]));
    });
    socket.on("error", () => resolve(null));
    socket.on("connect", () =>
      socket.write(JSON.stringify({ id, command: "list_tabs", params: { clientId: "probe" } }) + "\n"));
  });
}

const older = chrome("older");
await sleep(500);
const newer = chrome("newer");
await sleep(500);

const both = await call(1);
if (!both?.ok) fail(`with both hosts connected the call failed: ${JSON.stringify(both)}`);

const exited = new Promise((resolve) => newer.once("exit", resolve));
newer.kill();
await exited;
await sleep(500);

const after = await call(2);
if (!after?.ok) fail(`the older host is still connected but the call failed: ${JSON.stringify(after)}`);
if (after.result?.host !== "older") fail(`expected the older host to answer, got ${JSON.stringify(after)}`);

cleanup();
console.log("ok: the older native host kept serving after the newer one dropped");
process.exit(0);
