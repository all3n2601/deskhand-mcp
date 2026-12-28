// Upload a packaged extension to the Chrome Web Store and, only when asked, submit it for review:
//   node scripts/chrome-web-store.mjs <chrome-store.zip> [--publish | --staged]
//
// Without a flag the zip is uploaded as a draft and nothing is submitted. --publish submits it for review and
// publishes when it passes (publishType DEFAULT_PUBLISH). --staged submits it for review and holds it once approved
// until a person publishes it in the dashboard (STAGED_PUBLISH, within 30 days).
//
// Chrome Web Store API v2 (https://developer.chrome.com/docs/webstore/using-api). The item must already exist: the API
// cannot create one, so the first version and its listing are done by hand in the Developer Dashboard.
// Environment (all required): CWS_CLIENT_ID, CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN (OAuth, scope
// https://www.googleapis.com/auth/chromewebstore), CWS_PUBLISHER_ID, CWS_EXTENSION_ID.
// Nothing here is ever printed except state names and the version; the token and secrets stay in memory.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const API = "https://chromewebstore.googleapis.com";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export class StoreError extends Error {}
const fail = (msg) => { throw new StoreError(msg); };

export const itemName = (publisherId, itemId) => {
  if (!/^[A-Za-z0-9_-]+$/.test(publisherId ?? "")) fail("CWS_PUBLISHER_ID is missing or has characters an id does not have");
  if (!/^[a-p]{32}$/.test(itemId ?? "")) fail("CWS_EXTENSION_ID is missing or is not a 32 letter (a-p) extension id");
  return `publishers/${publisherId}/items/${itemId}`;
};

// The upload page says UPLOAD_IN_PROGRESS and the enum page says IN_PROGRESS: accept both.
export const inProgress = (s) => s === "IN_PROGRESS" || s === "UPLOAD_IN_PROGRESS";

async function json(res, what) {
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = null; }
  if (!res.ok) {
    const detail = body?.error?.message ?? (body === null ? text.slice(0, 200) : "");
    fail(`${what}: HTTP ${res.status}${detail ? ` ${detail}` : ""}`);
  }
  if (body === null) fail(`${what}: the answer is not JSON`);
  return body;
}

export async function accessToken(env, fetchImpl = fetch) {
  for (const k of ["CWS_CLIENT_ID", "CWS_CLIENT_SECRET", "CWS_REFRESH_TOKEN"]) if (!env[k]) fail(`${k} is not set`);
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.CWS_CLIENT_ID, client_secret: env.CWS_CLIENT_SECRET, refresh_token: env.CWS_REFRESH_TOKEN, grant_type: "refresh_token" }),
  });
  const body = await json(res, "token request");
  if (!body.access_token) fail("token request: no access_token in the answer");
  return body.access_token;
}

export async function upload({ token, name, zip, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 5000, maxPolls = 60 }) {
  const auth = { authorization: `Bearer ${token}` };
  let body = await json(await fetchImpl(`${API}/upload/v2/${name}:upload`, { method: "POST", headers: auth, body: zip }), "upload");
  let state = body.uploadState;
  for (let i = 0; inProgress(state); i++) {
    if (i >= maxPolls) fail(`upload still ${state} after ${maxPolls} checks`);
    await sleep(pollMs);
    const s = await json(await fetchImpl(`${API}/v2/${name}:fetchStatus`, { headers: auth }), "fetchStatus");
    state = s.lastAsyncUploadState;
    if (state === undefined) fail("fetchStatus: no lastAsyncUploadState while the upload was in progress");
    body = { ...body, crxVersion: body.crxVersion ?? s.submittedItemRevisionStatus?.distributionChannels?.[0]?.crxVersion };
  }
  if (state !== "SUCCEEDED") fail(`upload ended as ${state ?? "(no state)"}`);
  return { state, crxVersion: body.crxVersion };
}

export async function publish({ token, name, staged = false, fetchImpl = fetch }) {
  const res = await fetchImpl(`${API}/v2/${name}:publish`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ publishType: staged ? "STAGED_PUBLISH" : "DEFAULT_PUBLISH" }),
  });
  const body = await json(res, "publish");
  return { state: body.state, warnings: (body.warningInfo?.warnings ?? []).map((w) => w.reason) };
}

export async function main(argv, env = process.env, fetchImpl = fetch) {
  const args = argv.filter((a) => !a.startsWith("--"));
  const flags = argv.filter((a) => a.startsWith("--"));
  if (args.length !== 1 || flags.some((f) => f !== "--publish" && f !== "--staged") || (flags.includes("--publish") && flags.includes("--staged"))) {
    console.error("usage: node scripts/chrome-web-store.mjs <chrome-store.zip> [--publish | --staged]");
    return 2;
  }
  try {
    const name = itemName(env.CWS_PUBLISHER_ID, env.CWS_EXTENSION_ID);
    const zip = readFileSync(args[0]);
    if (zip.length === 0) fail(`${args[0]} is empty`);
    const token = await accessToken(env, fetchImpl);
    const up = await upload({ token, name, zip, fetchImpl });
    console.log(`uploaded ${args[0]}: ${up.state}${up.crxVersion ? `, version ${up.crxVersion}` : ""}`);
    if (!flags.length) { console.log("not submitted (no --publish or --staged): the upload is a draft in the dashboard"); return 0; }
    const p = await publish({ token, name, staged: flags[0] === "--staged", fetchImpl });
    console.log(`submitted for review (${flags[0].slice(2)}): ${p.state}${p.warnings.length ? `, warnings: ${p.warnings.join(", ")}` : ""}`);
    return 0;
  } catch (e) {
    if (!(e instanceof StoreError)) throw e;
    console.error(`error: ${e.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));
