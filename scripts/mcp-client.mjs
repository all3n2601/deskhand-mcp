// A minimal stdio MCP client for driving the real server in live tests.
//
//   const server = await McpServer.start(binary, { COMPUTER_USE_BACKGROUND_ONLY: "1" });
//   const result = await server.call("list_apps", {});
//   server.close();
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export class McpServer {
  static async start(binary, env = {}) {
    const server = new McpServer(binary, env);
    await server.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "deskhand-live-test", version: "0" },
    });
    server.notify("notifications/initialized", {});
    return server;
  }

  // `spawnChild` is for tests, which hand in a fake process.
  constructor(binary, env, spawnChild = spawn) {
    this.child = spawnChild(binary, [], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => { this.stderr += chunk; });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    });
    this.child.on("exit", (code) => {
      for (const waiter of this.pending.values()) waiter.reject(new Error(`server exited (${code}): ${this.stderr}`));
      this.pending.clear();
    });
  }

  request(method, params, timeoutMs = 60_000) {
    const id = this.nextId++;
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Tell the server too, so an abandoned call does not run (or keep
        // others queued behind it) after the caller has given up on it.
        if (this.child.stdin.writable !== false) {
          this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
        }
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
    });
  }

  notify(method, params) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  /** Call a tool; returns { text, isError, structured, images }. */
  async call(name, args = {}, timeoutMs) {
    const result = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    const content = result.content ?? [];
    return {
      text: content.filter((c) => c.type === "text").map((c) => c.text).join("\n"),
      images: content.filter((c) => c.type === "image"),
      isError: result.isError === true,
      structured: result.structuredContent,
      raw: result,
    };
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}
