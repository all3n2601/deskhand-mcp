// An in-memory stand-in for `reg.exe`, so the registry guard and the Firefox native-messaging plan can be tested on any machine without
// touching a real registry. It understands exactly the calls lib/registry.mjs makes: query [/ve], export KEY FILE /y, import FILE,
// delete KEY /f, add KEY [/ve | /v NAME] /t REG_SZ /d VALUE /f. Exports are written the way reg.exe writes them (UTF-16LE with a byte-order
// mark, `HKEY_CURRENT_USER` for `HKCU`, quotes and backslashes escaped in values), so a file this makes is read back the way a real one is.
//   const fake = fakeRegistry({ "HKCU\\Software\\Mozilla\\NativeMessagingHosts\\dev.deskhand.engine": "C:\\old.json" });
//   fake.reg(...args) -> { status, stdout, stderr };  fake.calls (every call, in order);  fake.value(key);  fake.exists(key);  fake.dump()
import { readFileSync, writeFileSync } from "node:fs";

const norm = (k) => k.replace(/^HKEY_CURRENT_USER\\/i, "HKCU\\").replace(/\\+$/, "");
const id = (k) => norm(k).toLowerCase();
const esc = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const unesc = (s) => s.replace(/\\(["\\])/g, "$1");

export function fakeRegistry(initial = {}) {
  const keys = new Map(); // id -> { name, values: Map(valueName -> string) }
  const calls = [];
  const ensure = (key) => {
    const parts = norm(key).split("\\");
    for (let i = 2; i <= parts.length; i++) { // HKCU\Software is always there
      const name = parts.slice(0, i).join("\\");
      if (!keys.has(id(name))) keys.set(id(name), { name, values: new Map() });
    }
    return keys.get(id(key));
  };
  ensure("HKCU\\Software"); // always there
  for (const [k, v] of Object.entries(initial)) { const e = ensure(k); if (v !== null) e.values.set("", v); }
  const children = (key) => [...keys.values()].filter((e) => id(e.name).startsWith(id(key) + "\\") && !id(e.name).slice(id(key).length + 1).includes("\\"));
  const descendants = (key) => [...keys.values()].filter((e) => id(e.name).startsWith(id(key) + "\\"));
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const fail = (stderr) => ({ status: 1, stdout: "", stderr });
  const section = (e) => [`[HKEY_CURRENT_USER\\${e.name.slice(5)}]`, ...[...e.values].map(([n, v]) => `${n === "" ? "@" : `"${esc(n)}"`}="${esc(v)}"`), ""].join("\r\n");
  const parse = (text) => {
    const out = []; let cur = null;
    for (const line of text.split(/\r?\n/)) {
      const h = /^\[(-?)(HKEY_CURRENT_USER\\.*)\]$/.exec(line);
      if (h) { cur = { remove: h[1] === "-", key: norm(h[2]), values: [] }; out.push(cur); continue; }
      const v = cur && /^(@|"((?:[^"\\]|\\.)*)")="((?:[^"\\]|\\.)*)"$/.exec(line);
      if (v) cur.values.push([v[1] === "@" ? "" : unesc(v[2]), unesc(v[3])]);
    }
    return out;
  };
  const reg = (...args) => {
    calls.push(args);
    const [cmd, key] = args;
    switch (cmd) {
      case "query": {
        const e = keys.get(id(key));
        if (!e) return fail("ERROR: The system was unable to find the specified registry key or value.");
        if (args.includes("/ve")) {
          return e.values.has("") ? ok(`\r\n${e.name}\r\n    (Default)    REG_SZ    ${e.values.get("")}\r\n`) : fail("ERROR: The system was unable to find the specified registry key or value.");
        }
        const lines = [e.name, ...[...e.values].map(([n, v]) => `    ${n === "" ? "(Default)" : n}    REG_SZ    ${v}`), ...children(key).map((c) => c.name)];
        return ok(lines.length === 1 ? "" : "\r\n" + lines.join("\r\n") + "\r\n");
      }
      case "export": {
        const e = keys.get(id(key));
        if (!e) return fail("ERROR: The system was unable to find the specified registry key or value.");
        const body = ["Windows Registry Editor Version 5.00", "", section(e), ...descendants(key).sort((a, b) => a.name.localeCompare(b.name)).map(section)].join("\r\n") + "\r\n";
        writeFileSync(args[2], Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, "utf16le")]));
        return ok("The operation completed successfully.");
      }
      case "import": {
        let raw; try { raw = readFileSync(key); } catch { return fail("ERROR: Error accessing the file."); }
        const text = raw[0] === 0xff && raw[1] === 0xfe ? raw.subarray(2).toString("utf16le") : raw.toString("utf8");
        for (const s of parse(text)) {
          if (s.remove) { for (const d of [...descendants(s.key), keys.get(id(s.key))].filter(Boolean)) keys.delete(id(d.name)); continue; }
          const e = ensure(s.key);
          for (const [n, v] of s.values) e.values.set(n, v);
        }
        return ok("The operation completed successfully.");
      }
      case "delete": {
        if (!keys.has(id(key))) return fail("ERROR: The system was unable to find the specified registry key or value.");
        for (const d of descendants(key)) keys.delete(id(d.name));
        keys.delete(id(key));
        return ok("The operation completed successfully.");
      }
      case "add": {
        const at = (flag) => args.indexOf(flag);
        const data = args[at("/d") + 1];
        const name = args.includes("/ve") ? "" : args[at("/v") + 1];
        ensure(key).values.set(name, data);
        return ok("The operation completed successfully.");
      }
      default: return fail(`fake reg: unsupported command ${cmd}`);
    }
  };
  return {
    reg, calls,
    exists: (k) => keys.has(id(k)),
    value: (k) => keys.get(id(k))?.values.get("") ?? null,
    set: (k, v, name = "") => { ensure(k).values.set(name, v); },
    dump: () => [...keys.values()].map((e) => `${e.name} ${JSON.stringify([...e.values])}`).sort(),
  };
}
