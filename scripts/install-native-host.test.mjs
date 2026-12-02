// Regression test: a host binary under Desktop/Documents/Downloads hangs inside
// dyld when Chrome launches it (macOS holds the open back), so the extension
// never connects. The installer must run a copy from the support directory.
//
//   node scripts/install-native-host.test.mjs [path/to/deskhand]
//
// Runs under a throwaway COMPUTER_USE_HOME so Chrome's and Zen's real host manifests are untouched.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const bin = path.resolve(process.argv[2] ?? "macos/.build/release/deskhand");
const home = fs.mkdtempSync("/tmp/cu-install-");
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  fs.rmSync(home, { recursive: true, force: true });
  process.exit(1);
};

const supportDir = path.join(home, "Library/Application Support/deskhand-test");
fs.mkdirSync(path.join(home, "Library/Application Support/Google/Chrome"), { recursive: true });
const profile = JSON.stringify({
  name: "install-test",
  envPrefix: "INSTALL_TEST_",
  supportDir,
  bridgeSocket: path.join(home, "b.sock"),
  nativeHostNames: ["dev.deskhand.install_test"],
  extensionIds: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
});
const install = (binary) =>
  execFileSync(binary, ["--profile", profile, "install-native-host", "--binary", binary], {
    env: { ...process.env, COMPUTER_USE_HOME: home },
    encoding: "utf8",
  });

// A build under ~/Desktop is the case that hangs.
const held = path.join(home, "Desktop/work/build/deskhand");
fs.mkdirSync(path.dirname(held), { recursive: true });
fs.copyFileSync(bin, held);
fs.chmodSync(held, 0o755);
install(held);
const wrapper = fs.readFileSync(path.join(supportDir, "native-host"), "utf8");
const copy = path.join(supportDir, "deskhand");
if (!wrapper.includes(`'${copy}'`)) fail(`the wrapper should run the copy in the support directory:\n${wrapper}`);
if (wrapper.includes(held)) fail(`the wrapper still runs the Desktop build:\n${wrapper}`);
if (!fs.existsSync(copy) || (fs.statSync(copy).mode & 0o111) === 0) fail("the copy is missing or not executable");
if (!fs.readFileSync(path.join(supportDir, "zen-native-host"), "utf8").includes(`'${copy}'`)) fail("the Zen wrapper should run the copy too");
execFileSync(copy, ["--profile", profile, "identity"], { encoding: "utf8" });

// Installing again from the same place replaces the copy, never leaves a temp file behind.
install(held);
const leftovers = fs.readdirSync(supportDir).filter((name) => name.startsWith(".deskhand."));
if (leftovers.length) fail(`temporary files left behind: ${leftovers}`);

// A build outside those folders is used where it is.
const outside = path.join(home, "Applications/deskhand");
fs.mkdirSync(path.dirname(outside), { recursive: true });
fs.copyFileSync(bin, outside);
fs.chmodSync(outside, 0o755);
install(outside);
if (!fs.readFileSync(path.join(supportDir, "native-host"), "utf8").includes(`'${outside}'`)) {
  fail("a binary outside Desktop/Documents/Downloads should be used in place");
}

fs.rmSync(home, { recursive: true, force: true });
console.log("ok: a build under Desktop is copied to the support directory and the wrapper runs the copy");
