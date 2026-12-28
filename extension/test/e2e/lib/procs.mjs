// Process helpers that differ between Unix and Windows, so the harness and its scenarios do not need to know which they run on.
import { spawnSync } from "node:child_process";

const win = process.platform === "win32";
const ps = (script, timeout = 30_000) => spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], { encoding: "utf8", windowsHide: true, timeout });

/** Kill a process and everything it started (a browser has helper processes). Unix: the group a `detached` spawn made. */
export function killTree(pid) {
  if (!pid) return;
  if (win) { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }); return; }
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

/** The ids of the processes whose command line contains `needle` (never this one). Unix `pgrep -f`; Windows the process table. */
/** `name`, if given, also has to be the image name (Windows: Chrome starts a host through `cmd.exe /d /s /c "host.exe"`, two processes with one command line). */
export function pidsMatching(needle, name) {
  if (!win) return (spawnSync("pgrep", ["-f", needle], { encoding: "utf8" }).stdout || "").split("\n").filter(Boolean).map(Number).filter((p) => p !== process.pid);
  // the needle is data, not code: it reaches PowerShell in an environment variable
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($env:DH_NEEDLE, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.ProcessId -ne $PID -and (-not $env:DH_NAME -or $_.Name -eq $env:DH_NAME) } | ForEach-Object { $_.ProcessId }"],
  { encoding: "utf8", windowsHide: true, env: { ...process.env, DH_NEEDLE: needle, DH_NAME: name ?? "" }, timeout: 30_000 });
  return (r.stdout || "").split(/\r?\n/).filter(Boolean).map(Number).filter((p) => p !== process.pid);
}

const NT = `Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr h); [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr h);'`;

/** Freeze a process without closing anything it holds (SIGSTOP; on Windows NtSuspendProcess). */
export function suspend(pid) {
  if (!win) { process.kill(pid, "SIGSTOP"); return; }
  const r = ps(`${NT}; $p = [System.Diagnostics.Process]::GetProcessById(${Number(pid)}); $s = [W.N]::NtSuspendProcess($p.Handle); if ($s -ne 0) { exit 1 }`);
  if (r.status !== 0) throw new Error(`could not suspend ${pid}: ${r.stderr}`);
}
/** Let a frozen process run again (SIGCONT; on Windows NtResumeProcess). */
export function resume(pid) {
  if (!win) { process.kill(pid, "SIGCONT"); return; }
  ps(`${NT}; $p = [System.Diagnostics.Process]::GetProcessById(${Number(pid)}); [void][W.N]::NtResumeProcess($p.Handle)`);
}
