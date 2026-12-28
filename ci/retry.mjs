#!/usr/bin/env node
// Runs a command and, if it fails, runs it again, up to N attempts in all.
//   node ci/retry.mjs <attempts> <command> [args...]
// For the CI steps that drive a real window, a real browser or the real clock on a shared runner, where a rare timing
// race is not a bug in the change under test. A command that fails every attempt fails the step, with the last
// attempt's exit code. A command that passes only on a later attempt still passes, and says so loudly: a warning
// annotation on the run ("flaky: ... passed on attempt 2 of 2") and a line in the job summary, so it is seen and
// fixed instead of retried forever. Node only, no dependencies, so it works the same on all three runners.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const [attemptsArg, cmd, ...args] = process.argv.slice(2);
const attempts = Number(attemptsArg);
if (!Number.isInteger(attempts) || attempts < 1 || !cmd) {
  console.error("usage: node ci/retry.mjs <attempts> <command> [args...]");
  process.exit(2);
}

const shown = [cmd, ...args].join(" ").replace(/\s+/g, " ").slice(0, 120);
let code = 1;
for (let attempt = 1; attempt <= attempts; attempt++) {
  if (attempt > 1) console.log(`::group::attempt ${attempt} of ${attempts}: ${shown}`);
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  code = r.status ?? (r.error ? 127 : 1);
  if (attempt > 1) console.log("::endgroup::");
  if (code === 0) {
    if (attempt > 1) {
      const msg = `flaky: \`${shown}\` passed on attempt ${attempt} of ${attempts}`;
      console.log(`::warning title=Flaky step::${msg}`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${msg}\n`);
    }
    process.exit(0);
  }
  if (r.error) console.error(`could not run ${cmd}: ${r.error.message}`);
  console.error(`::warning::attempt ${attempt} of ${attempts} failed (exit ${code}): ${shown}`);
}
process.exit(code);
