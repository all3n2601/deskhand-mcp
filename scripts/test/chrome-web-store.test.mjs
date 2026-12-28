// Tests for scripts/chrome-web-store.mjs:  node --test scripts/test/chrome-web-store.test.mjs
// A fake fetch stands in for Google: no network, no credentials.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { itemName, accessToken, upload, publish, main, inProgress } from "../chrome-web-store.mjs";

const ITEM = "a".repeat(32);
const NAME = `publishers/pub-1/items/${ITEM}`;
const ENV = { CWS_CLIENT_ID: "id", CWS_CLIENT_SECRET: "secret", CWS_REFRESH_TOKEN: "refresh", CWS_PUBLISHER_ID: "pub-1", CWS_EXTENSION_ID: ITEM };
const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

/** A fake fetch that answers from a list of [urlSubstring, answer] in order and records every call. */
const fake = (routes) => {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const i = routes.findIndex(([m]) => String(url).includes(m));
    if (i < 0) throw new Error(`unexpected request ${url}`);
    const [, answer] = routes[i];
    return typeof answer === "function" ? answer() : answer;
  };
  f.calls = calls;
  return f;
};
const noSleep = async () => {};

test("itemName refuses ids that are not an id", () => {
  assert.equal(itemName("pub-1", ITEM), NAME);
  assert.throws(() => itemName("pub/1", ITEM), /CWS_PUBLISHER_ID/);
  assert.throws(() => itemName("pub-1", "short"), /CWS_EXTENSION_ID/);
  assert.throws(() => itemName("pub-1", "z".repeat(32)), /CWS_EXTENSION_ID/);
  assert.throws(() => itemName(undefined, ITEM), /CWS_PUBLISHER_ID/);
});

test("both spellings of the in-progress state are waited on", () => {
  assert.ok(inProgress("IN_PROGRESS") && inProgress("UPLOAD_IN_PROGRESS"));
  assert.ok(!inProgress("SUCCEEDED") && !inProgress("FAILED") && !inProgress(undefined));
});

test("accessToken posts the refresh grant as a form and returns the token", async () => {
  const f = fake([["oauth2.googleapis.com/token", reply({ access_token: "tok", expires_in: 3600 })]]);
  assert.equal(await accessToken(ENV, f), "tok");
  const { init } = f.calls[0];
  assert.equal(init.method, "POST");
  const form = new URLSearchParams(String(init.body));
  assert.deepEqual([form.get("grant_type"), form.get("client_id"), form.get("client_secret"), form.get("refresh_token")], ["refresh_token", "id", "secret", "refresh"]);
});

test("accessToken names a missing secret and a refused grant without echoing a value", async () => {
  await assert.rejects(accessToken({ ...ENV, CWS_REFRESH_TOKEN: "" }, fake([])), /CWS_REFRESH_TOKEN is not set/);
  await assert.rejects(accessToken(ENV, fake([["token", reply({ error: { message: "invalid_grant" } }, 400)]])), /HTTP 400 invalid_grant/);
  await assert.rejects(accessToken(ENV, fake([["token", reply({})]])), /no access_token/);
});

test("upload sends the zip bytes to the /upload/ address and succeeds at once", async () => {
  const f = fake([[":upload", reply({ uploadState: "SUCCEEDED", crxVersion: "0.13.0" })]]);
  const zip = Buffer.from("zip bytes");
  const r = await upload({ token: "tok", name: NAME, zip, fetchImpl: f, sleep: noSleep });
  assert.deepEqual(r, { state: "SUCCEEDED", crxVersion: "0.13.0" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, `https://chromewebstore.googleapis.com/upload/v2/${NAME}:upload`);
  assert.equal(f.calls[0].init.headers.authorization, "Bearer tok");
  assert.equal(f.calls[0].init.body, zip);
});

test("upload polls fetchStatus while in progress, then reports the final state", async () => {
  let polls = 0;
  const f = fake([
    [":upload", reply({ uploadState: "IN_PROGRESS" })],
    [":fetchStatus", () => reply({ lastAsyncUploadState: ++polls < 3 ? "IN_PROGRESS" : "SUCCEEDED", submittedItemRevisionStatus: { distributionChannels: [{ crxVersion: "0.13.0" }] } })],
  ]);
  const r = await upload({ token: "t", name: NAME, zip: Buffer.from("z"), fetchImpl: f, sleep: noSleep });
  assert.equal(polls, 3);
  assert.deepEqual(r, { state: "SUCCEEDED", crxVersion: "0.13.0" });
});

test("upload fails on a failed state, on a stuck upload and on an HTTP error", async () => {
  const z = Buffer.from("z");
  await assert.rejects(upload({ token: "t", name: NAME, zip: z, sleep: noSleep, fetchImpl: fake([[":upload", reply({ uploadState: "FAILED" })]]) }), /upload ended as FAILED/);
  await assert.rejects(upload({ token: "t", name: NAME, zip: z, sleep: noSleep, fetchImpl: fake([[":upload", reply({})]]) }), /no state/);
  await assert.rejects(upload({ token: "t", name: NAME, zip: z, sleep: noSleep, maxPolls: 2, fetchImpl: fake([[":upload", reply({ uploadState: "IN_PROGRESS" })], [":fetchStatus", reply({ lastAsyncUploadState: "IN_PROGRESS" })]]) }), /still IN_PROGRESS after 2/);
  await assert.rejects(upload({ token: "t", name: NAME, zip: z, sleep: noSleep, fetchImpl: fake([[":upload", reply({ error: { message: "version must be greater" } }, 400)]]) }), /HTTP 400 version must be greater/);
});

test("publish asks for DEFAULT_PUBLISH, or STAGED_PUBLISH when staged", async () => {
  const f = fake([[":publish", reply({ state: "PENDING_REVIEW", warningInfo: { warnings: [{ reason: "W1" }] } })]]);
  assert.deepEqual(await publish({ token: "t", name: NAME, fetchImpl: f }), { state: "PENDING_REVIEW", warnings: ["W1"] });
  assert.equal(JSON.parse(f.calls[0].init.body).publishType, "DEFAULT_PUBLISH");
  assert.equal(f.calls[0].url, `https://chromewebstore.googleapis.com/v2/${NAME}:publish`);
  await publish({ token: "t", name: NAME, staged: true, fetchImpl: f });
  assert.equal(JSON.parse(f.calls[1].init.body).publishType, "STAGED_PUBLISH");
});

const withZip = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "dh-cws-"));
  const zip = join(dir, "chrome-store.zip");
  writeFileSync(zip, "zip bytes");
  try { return await fn(zip); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const happy = () => fake([
  ["oauth2.googleapis.com/token", reply({ access_token: "tok" })],
  [":upload", reply({ uploadState: "SUCCEEDED", crxVersion: "0.13.0" })],
  [":publish", reply({ state: "PENDING_REVIEW" })],
]);

test("without a flag main uploads and never submits", async () => {
  await withZip(async (zip) => {
    const f = happy();
    assert.equal(await main([zip], ENV, f), 0);
    assert.ok(!f.calls.some((c) => c.url.includes(":publish")), "a draft upload must not submit");
  });
});

test("--publish and --staged submit after the upload; both together are refused", async () => {
  await withZip(async (zip) => {
    const f = happy();
    assert.equal(await main([zip, "--publish"], ENV, f), 0);
    assert.equal(f.calls.at(-1).url.endsWith(":publish"), true);
    assert.equal(await main([zip, "--staged"], ENV, happy()), 0);
    assert.equal(await main([zip, "--publish", "--staged"], ENV, happy()), 2);
    assert.equal(await main([zip, "--nonsense"], ENV, happy()), 2);
    assert.equal(await main([], ENV, happy()), 2);
  });
});

test("a failed upload stops before publish and exits 1", async () => {
  await withZip(async (zip) => {
    const f = fake([["oauth2.googleapis.com/token", reply({ access_token: "tok" })], [":upload", reply({ uploadState: "FAILED" })], [":publish", reply({ state: "PENDING_REVIEW" })]]);
    assert.equal(await main([zip, "--publish"], ENV, f), 1);
    assert.ok(!f.calls.some((c) => c.url.includes(":publish")));
  });
});

test("a missing secret exits 1 before any request is made", async () => {
  await withZip(async (zip) => {
    const f = fake([]);
    assert.equal(await main([zip], { ...ENV, CWS_CLIENT_SECRET: "" }, f), 1);
    assert.equal(f.calls.length, 0);
  });
});
