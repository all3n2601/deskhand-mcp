// What the window-state matrix does to a browser with windows on macOS, without any permission: hide and show an app, cover a part of
// the screen with a window of another process, say and put back who is in front. Only ever given the pid of the run's own browser.
import { spawn, spawnSync } from "node:child_process";

const jxa = (script) => {
  const r = spawnSync("osascript", ["-l", "JavaScript", "-e", `ObjC.import("AppKit"); ${script}`], { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) throw new Error(`osascript: ${r.stderr}`);
  return r.stdout.trim();
};
const app = (pid) => `$.NSRunningApplication.runningApplicationWithProcessIdentifier(${Number(pid)})`;
export const hideApp = (pid) => jxa(`${app(pid)}.hide`);
export const unhideApp = (pid) => jxa(`${app(pid)}.unhide`);
export const isHidden = (pid) => jxa(`${app(pid)}.hidden`) === "true" || jxa(`${app(pid)}.hidden`) === "1";
/** Back to the front with it; nothing when it has ended meanwhile. */
export const activate = (pid) => jxa(`const a = ${app(pid)}; if (!a.isNil()) a.activateWithOptions(2); ""`);
export const frontPid = () => Number(jxa(`$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier`));

/** A plain opaque window of another process over the rectangle (screen points, from the top left), until the returned function is called. */
export function cover({ left, top, width, height }) {
  const p = spawn("osascript", ["-l", "JavaScript", "-e", `
    ObjC.import("AppKit");
    const a = $.NSApplication.sharedApplication; a.setActivationPolicy(1);
    const h = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
    const w = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(${left}, h - ${top} - ${height}, ${width}, ${height}), 0, 2, false);
    w.setOpaque(true); w.setBackgroundColor($.NSColor.darkGrayColor); w.setLevel(3); w.orderFrontRegardless;
    a.run;`], { stdio: "ignore" });
  return () => { try { p.kill("SIGKILL"); } catch {} };
}
