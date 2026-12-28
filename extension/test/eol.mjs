// The extension's sources, its tests and the shell scripts must be LF in the working tree on every platform. Git for Windows
// defaults to core.autocrlf=true, which checks text files out with CRLF; a script that reads the source and matches it with an
// LF-only pattern (xframes.mjs takes `probeFrame` out of background.js) then finds nothing, and a `sh` script with CRLF endings
// fails on a real Linux `sh`. .gitattributes pins these paths to LF (`eol=lf`), so a checkout is LF whatever the setting.
//   node extension/test/eol.mjs   -> exit 0 pass, 1 fail
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE = /\.(js|mjs|html|json|css|sh|ps1)$/;
const walk = (d) => readdirSync(d).flatMap((n) => {
  const p = join(d, n);
  if (n === "node_modules" || n === "signed" || n === "store") return [];
  return statSync(p).isDirectory() ? walk(p) : SOURCE.test(n) ? [p] : [];
});
const files = [...walk(join(root, "extension")), ...walk(join(root, "ci")).filter((f) => f.endsWith(".sh"))];
let bad = 0;
for (const f of files) {
  if (readFileSync(f).includes(13)) { bad++; console.log(`FAIL ${relative(root, f).replaceAll("\\", "/")} has CR (CRLF) line endings in the working tree`); }
}
console.log(bad ? `${bad} of ${files.length} files have CRLF endings (core.autocrlf=true without an eol=lf rule in .gitattributes?)` : `ok   ${files.length} files, all LF`);
process.exit(bad ? 1 : 0);
