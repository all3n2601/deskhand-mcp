#!/usr/bin/env node
// A file changed against the base ref must not classify a new error by
// scanning its sentence. The fallback scanner in deep.rs and DeepLogic.swift
// stays for strings that have not been migrated. Migrated failures are built
// with Failure / DeskhandFailure (fail, refuse, or publish) at the return.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const base = process.argv[2] || "origin/main";
let diff;
try {
  diff = execFileSync(
    "git",
    ["diff", "-U0", base, "--", "macos/Sources", "windows-linux/src"],
    { encoding: "utf8" },
  );
} catch (error) {
  console.error(
    `failure construction: could not diff against ${base} (${error.message}). Fetch that ref and rerun.`,
  );
  process.exit(1);
}

const scannerCall = /\b(?:error_code|errorCode)\s*\(/;
const scannerDefinition = /\b(?:fn|func)\s+(?:error_code|errorCode)\b/;
const fallbackCall = /(?:let code = error_code\(text\)|errorCode\(text\)|errorCode\(s\))/;
const constructor = /fail\(|Failure::new|DeskhandFailure|publishFailure|refuse\(|\.publish\(/;
const needle =
  /no longer exists|unknown element_id|changed since get_app_state|Computer Use policy|declined to let the agent|error:\s*(?:verification_failed|foreground_required|stale_element|policy_blocked)\s*:/;
const errorSite = /return\s|Err\(|DesktopError|fail\(|refuse\(/;
const notAnError = /text\.contains|error_code\(|errorCode\(|serverInstructions|SERVER_INSTRUCTIONS|"description"/;

const failures = [];
let file = "";
let newLine = 0;
let hunk = [];

function testLines(path) {
  if (!path.endsWith(".rs")) return new Set();
  const lines = readFileSync(path, "utf8").split("\n");
  const inside = new Set();
  let arm = false;
  let depth = 0;
  let enteredAt = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/#\[cfg\(test\)\]/.test(line)) arm = true;
    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;
    if (arm && opens > 0 && enteredAt === null) {
      enteredAt = depth;
      arm = false;
    }
    depth += opens;
    if (enteredAt !== null && depth > enteredAt) inside.add(i + 1);
    depth -= closes;
    if (enteredAt !== null && depth <= enteredAt) enteredAt = null;
  }
  return inside;
}

const testsByFile = new Map();

function finishHunk() {
  if (!file || hunk.length === 0) {
    hunk = [];
    return;
  }
  const tests = testsByFile.get(file);
  const production = hunk.filter((entry) => !tests.has(entry.line));
  for (let index = 0; index < production.length; index++) {
    const entry = production[index];
    const text = entry.text;
    const trimmed = text.trim();
    if (trimmed.startsWith("//") || trimmed.startsWith("///") || trimmed.startsWith("*")) continue;
    if (scannerCall.test(text) && !scannerDefinition.test(text) && !fallbackCall.test(text)) {
      failures.push(`${file}:${entry.line}: new error_code() call; choose the code at the return`);
    }
    if (!needle.test(text) || notAnError.test(text)) continue;
    const window = production
      .slice(Math.max(0, index - 4), index + 1)
      .map((item) => item.text)
      .join("\n");
    if (constructor.test(window) || !errorSite.test(window)) continue;
    failures.push(`${file}:${entry.line}: new error is classified by its wording; build a Failure`);
  }
  hunk = [];
}

for (const line of diff.split("\n")) {
  if (line.startsWith("diff --git ")) {
    finishHunk();
    const match = line.match(/ b\/(.+)$/);
    file = match ? match[1] : "";
    if (file && !testsByFile.has(file)) testsByFile.set(file, testLines(file));
    continue;
  }
  if (line.startsWith("@@")) {
    finishHunk();
    const match = line.match(/\+(\d+)/);
    newLine = match ? Number(match[1]) : 0;
    continue;
  }
  if (line.startsWith("+++") || line.startsWith("---")) continue;
  if (line.startsWith("+")) {
    hunk.push({ line: newLine, text: line.slice(1) });
    newLine += 1;
    continue;
  }
  if (!line.startsWith("-") && !line.startsWith("\\")) newLine += 1;
}

finishHunk();

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("failure construction: changed files choose codes at the return");
