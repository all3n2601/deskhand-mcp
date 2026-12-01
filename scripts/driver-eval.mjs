#!/usr/bin/env node
// Deterministic driver evals. One line per case, no model.
//
//   node scripts/driver-eval.mjs --chrome <Chrome for Testing> [--server <deskhand>]
//   node scripts/driver-eval.mjs --only chrome --chrome <binary>
//   node scripts/driver-eval.mjs --only macos --server <deskhand>
//
// Chrome cases call the fill, upload, select/hover, dialog, page-error, and
// screenshot fixtures. macOS cases are a policy block, a strict-mode
// foreground refusal, and a background element click whose pointer and
// frontmost app stay put. Accessibility missing prints skip, not pass.

import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "./mcp-client.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const option = (name) => {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
};
const only = option("--only");
const chrome = option("--chrome");
const serverPath = option("--server") ?? defaultServer();
const results = [];

function defaultServer() {
  for (const relative of [
    "macos/.build/debug/deskhand",
    "macos/.build/out/Products/Debug/deskhand",
    "macos/.build/release/deskhand",
  ]) {
    const candidate = path.join(root, relative);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function report(status, name, detail = "") {
  results.push(status);
  const extra = detail ? `: ${detail.replace(/\s+/g, " ").slice(0, 360)}` : "";
  console.log(`${status.padEnd(4)} ${name}${extra}`);
}

function runNode(args, env = {}, timeoutMs = 240_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      out += "\ntimed out";
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
  });
}

async function commandCase(name, args, env) {
  const result = await runNode(args, env);
  if (result.code === 0) report("pass", name);
  else {
    const tail = result.out.trim().split("\n").slice(-6).join(" | ");
    report("fail", name, tail || `exit ${result.code}`);
  }
}

function accessibilityMissing(text) {
  return text.includes("Accessibility permission is not granted");
}

async function frontmost(server) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const text = (await server.call("list_apps", {})).text;
    const line = text.split("\n").find((row) => row.includes("FRONTMOST"));
    if (line) return line.split("  [")[0];
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return "";
}

function pointer() {
  const point = execFileSync("osascript", ["-l", "JavaScript", "-e",
    'ObjC.import("CoreGraphics"); var p = $.CGEventGetLocation($.CGEventCreate(null)); Math.round(p.x) + "," + Math.round(p.y)'],
  { encoding: "utf8" }).trim();
  return point;
}

async function extensionCases() {
  const file = "chrome-extension/background.test.mjs";
  await commandCase("dialog accept", [file], {
    DESKHAND_TEST_FILTER: "a JavaScript dialog pauses the tab until it is answered",
  });
  await commandCase("page errors", [file], {
    DESKHAND_TEST_FILTER: "page errors keep a failed request and strip its query",
  });
  await commandCase("tab screenshot", [file], {
    DESKHAND_TEST_FILTER: "a tab screenshot captures that tab and reports its CSS size",
  });
}

async function chromeSuites() {
  if (!chrome) {
    for (const name of ["fill readback", "upload consumed", "native select and hover"]) {
      report("fail", name, "pass --chrome <Chrome for Testing binary>");
    }
    return;
  }
  const base = ["scripts/snapshot-dom.test.mjs", "--chrome", chrome];
  await commandCase("fill readback", [...base, "--suite", "fill"]);
  await commandCase("upload consumed", [...base, "--suite", "upload"]);
  await commandCase("native select and hover", [...base, "--suite", "snapshot"]);
}

async function policyBlock() {
  const dir = mkdtempSync(path.join(tmpdir(), "deskhand-eval-"));
  const policy = path.join(dir, "policy.json");
  writeFileSync(policy, JSON.stringify({
    apps: { Finder: "block", "com.apple.finder": "block" },
  }));
  const server = await McpServer.start(serverPath, {
    COMPUTER_USE_POLICY: policy,
    COMPUTER_USE_SUPPORT_DIR: dir,
    COMPUTER_USE_BROWSER: "0",
  });
  try {
    const shot = await server.call("screenshot", { app: "Finder" });
    if (shot.isError && shot.structured?.error_code === "policy_blocked") report("pass", "policy block");
    else report("fail", "policy block", `${shot.structured?.error_code ?? ""} ${shot.text}`);
  } catch (error) {
    report("fail", "policy block", error.message);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function strictAndPointer() {
  const dir = mkdtempSync(path.join(tmpdir(), "deskhand-eval-"));
  const server = await McpServer.start(serverPath, {
    COMPUTER_USE_BACKGROUND_ONLY: "1",
    COMPUTER_USE_SUPPORT_DIR: dir,
    COMPUTER_USE_BROWSER: "0",
  });
  try {
    const probe = await server.call("get_app_state", { app: "Finder", max_elements: 1 });
    if (accessibilityMissing(probe.text)) {
      report("skip", "foreground_required", "Accessibility is not granted");
      report("skip", "background click pointer", "Accessibility is not granted");
      return;
    }
    try {
      const refused = await server.call("activate_app", { app: "Finder" });
      if (refused.isError && refused.structured?.error_code === "foreground_required") {
        report("pass", "foreground_required");
      } else {
        report("fail", "foreground_required", `${refused.structured?.error_code ?? ""} ${refused.text}`);
      }
    } catch (error) {
      report("fail", "foreground_required", error.message);
    }
    try {
      const beforeFront = await frontmost(server);
      const beforePointer = pointer();
      const state = await server.call("get_app_state", { app: "Finder", max_elements: 80 });
      if (state.isError) {
        report("fail", "background click pointer", state.text);
        return;
      }
      const elements = [...state.text.matchAll(/\[(e\d+)\] (StaticText|Image) "([^"]*)"/g)];
      const preferred = elements.find(([, , , label]) => /macintosh hd|item|byte|available/i.test(label))
        ?? elements.find(([, , role]) => role === "StaticText")
        ?? elements[0];
      if (!preferred) {
        report("skip", "background click pointer", "Finder exposed no element id");
        return;
      }
      const clicked = await server.call("click", { element_id: preferred[1] });
      const afterPointer = pointer();
      const afterFront = await frontmost(server);
      if (clicked.isError) {
        report("fail", "background click pointer", clicked.text);
      } else if (beforePointer !== afterPointer || beforeFront !== afterFront) {
        report("fail", "background click pointer",
          `pointer ${beforePointer} -> ${afterPointer}; frontmost ${beforeFront} -> ${afterFront}; ${clicked.text}`);
      } else {
        report("pass", "background click pointer");
      }
    } catch (error) {
      report("fail", "background click pointer", error.message);
    }
  } catch (error) {
    report("fail", "foreground_required", error.message);
    report("fail", "background click pointer", error.message);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (only !== "macos") {
  await extensionCases();
  await chromeSuites();
}
if (only !== "chrome") {
  if (!serverPath) {
    report("skip", "policy block", "no deskhand binary; pass --server");
    report("skip", "foreground_required", "no deskhand binary; pass --server");
    report("skip", "background click pointer", "no deskhand binary; pass --server");
  } else {
    await policyBlock();
    await strictAndPointer();
  }
}

const count = (status) => results.filter((item) => item === status).length;
console.log(`${count("pass")} passed, ${count("skip")} skipped, ${count("fail")} failed`);
process.exit(count("fail") === 0 ? 0 : 1);
