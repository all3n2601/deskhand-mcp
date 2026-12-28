#!/usr/bin/env node
'use strict';
// Finds the downloaded release binary for this platform (fetching it on the first run if npm skipped the postinstall)
// and runs it with the same arguments, stdio and exit code.
const { spawn } = require('node:child_process');
const { ensureBinary, defaultRoot } = require('../lib/launch');
const { install } = require('../lib/install');
const { httpsGet } = require('../lib/download');

async function main() {
  let bin;
  try {
    // stderr only: stdout is the MCP stream
    bin = await ensureBinary(defaultRoot, { install, download: httpsGet, log: (m) => console.error(`deskhand: ${m}`) });
  } catch (e) {
    console.error(`deskhand: ${e.message}`);
    process.exit(127);
  }

  const child = spawn(bin, process.argv.slice(2), { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('error', (e) => { console.error(`deskhand: cannot run ${bin}: ${e.message}`); process.exit(126); });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code === null ? 1 : code);
  });
}

main();
