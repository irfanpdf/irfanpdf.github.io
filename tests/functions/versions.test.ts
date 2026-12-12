/* Phase 4: patches, the version registry, and live-site rollback.
 *
 * What this file exists to prove:
 *
 *   1. everything is refused to an anonymous caller, and the state-changing
 *      routes are refused without the CSRF header - including the live
 *      rollback, which is the most consequential endpoint in the panel;
 *   2. a "ZIP" is really checked as one: local header, end-of-central-
 *      directory record and every central-directory entry walked, with the
 *      size and entry caps applied before anything is stored;
 *   3. an upload stores the exact bytes it hashed, and a download re-hashes
 *      them before serving - tampering with the stored value is caught and
 *      answered with 500 rather than handed out;
 *   4. the byte budget is bounded: the oldest stored copy is released when
 *      the cap is reached, its metadata survives, and the panel's own
 *      download for it fails honestly instead of returning something wrong;
 *   5. the registry only ever points at patches the server stored (the
 *      version label comes from the record, not the request), applying twice
 *      is refused, and rollback really moves the pointer back;
 *   6. live rollback does nothing at all without its three variables, and
 *      with them it sends the documented request to Cloudflare (asserted
 *      against a stubbed fetch - no test ever talks to Cloudflare), picks
 *      the previous production deployment, refuses ids it has not seen in
 *      the project's own list, and records both outcomes in the log.
 *   7. one row per file name: re-staging a name replaces the older row and
 *      releases its bytes, except when that row is what the registry points
 *      at - an upload must never rewrite "current".
 */

import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

import { onRequest as versionsEndpoint } from "../../functions/api/superadmin/versions.ts";
import { onRequest as patchEndpoint } from "../../functions/api/superadmin/patch.ts";
import { onRequest as versionEndpoint } from "../../functions/api/superadmin/version.ts";
import { onRequest as rollbackEndpoint } from "../../functions/api/superadmin/rollback.ts";
import { onRequestPost as setupPost } from "../../functions/api/superadmin/auth/setup.ts";
import { onRequestPost as loginPost } from "../../functions/api/superadmin/auth/login.ts";
import { onRequestGet as sessionGet } from "../../functions/api/superadmin/auth/session.ts";
import { loadAudit } from "../../functions/lib/audit.ts";
import { CLIENT_ITERATIONS_MIN } from "../../functions/lib/admin.ts";
import { pbkdf2Hex, randomHex, sha256BytesHex } from "../../functions/lib/crypto.ts";
import {
  MAX_STORED_PATCHES,
  base64ToBytes,
  bytesToBase64,
  loadPatchIndex,
  loadRegistry,
  patchDataKey,
  validateZip,
} from "../../functions/lib/versions.ts";
import { missingDeployVars, setDeployFetchForTests, type FetchLike } from "../../functions/lib/deploy.ts";

import {
  TEST_IP,
  TEST_SETUP_TOKEN,
  body,
  cookieFrom,
  get,
  makeEnv,
  post,
  resetIsolateState,
} from "./helpers.ts";

beforeEach(resetIsolateState);
afterEach(() => setDeployFetchForTests(null));

const PASSWORD = "a-perfectly-ordinary-password";

/* ------------------------------------------------------------- fixtures */

async function clientProof(password: string, salt: string): Promise<string> {
  return pbkdf2Hex(password, salt, CLIENT_ITERATIONS_MIN);
}

async function runSetup(env: ReturnType<typeof makeEnv>): Promise<string> {
  const salt = randomHex(16);
  const proof = await clientProof(PASSWORD, salt);
  const res = await setupPost({
    request: post("/api/superadmin/auth/setup", {
      setupToken: TEST_SETUP_TOKEN,
      salt,
      iterations: CLIENT_ITERATIONS_MIN,
      proof,
    }),
    env,
    params: {},
  });
  if (res.status !== 200 && res.status !== 201) throw new Error(`setup failed: ${res.status}`);
  return salt;
}

async function signedIn(env: ReturnType<typeof makeEnv>): Promise<{ cookie: string; csrf: string }> {
  const salt = await runSetup(env);
  const proof = await clientProof(PASSWORD, salt);
  const res = await loginPost({
    request: post("/api/superadmin/auth/login", { proof }),
    env,
    params: {},
  });
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status}`);
  const cookie = cookieFrom(res);
  const session = await sessionGet({ request: get("/api/superadmin/auth/session", { Cookie: cookie }), env, params: {} });
  return { cookie, csrf: String((await body(session)).csrfToken) };
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * A real ZIP, stored (no compression).
 *
 * The central-directory CRC is written as 0 on purpose: this validator reads
 * headers and never decompresses or checks CRCs, and a real archive built by
 * a real tool is exercised through the same code path by the local wrangler
 * run of scripts/verify-superadmin.mjs.
 */
function makeZip(entries: { name: string; data?: string }[]): Uint8Array<ArrayBuffer> {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc.encode(entry.name);
    const dataBytes = enc.encode(entry.data ?? "");

    const local = new Uint8Array(30 + nameBytes.length + dataBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint32(14, 0, true); // crc
    lv.setUint32(18, dataBytes.length, true);
    lv.setUint32(22, dataBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(dataBytes, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, 0, true); // crc
    cv.setUint32(20, dataBytes.length, true);
    cv.setUint32(24, dataBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);

    offset += local.length;
  }

  const centralDir = concat(centrals);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDir.length, true);
  ev.setUint32(16, offset, true);
  return concat([...locals, centralDir, eocd]);
}

/** A multipart request carrying a file plus the two text fields. */
function uploadRequest(
  cookie: string,
  csrf: string,
  fields: { name: string; bytes: Uint8Array; version?: string; note?: string },
  ip = TEST_IP,
): Request {
  const boundary = "----irfantestboundary0123456789";
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  parts.push(
    enc.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fields.name}"\r\n` +
        `Content-Type: application/zip\r\n\r\n`,
    ),
  );
  parts.push(fields.bytes);
  parts.push(enc.encode("\r\n"));
  if (fields.version !== undefined) {
    parts.push(
      enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="version"\r\n\r\n${fields.version}\r\n`),
    );
  }
  if (fields.note !== undefined) {
    parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n${fields.note}\r\n`));
  }
  parts.push(enc.encode(`--${boundary}--\r\n`));

  return new Request("https://irfanpdf.pages.dev/api/superadmin/patch", {
    method: "POST",
    headers: {
      Cookie: cookie,
      "X-CSRF-Token": csrf,
      "CF-Connecting-IP": ip,
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
    },
    body: concat(parts),
  });
}

function stage(
  env: ReturnType<typeof makeEnv>,
  cookie: string,
  csrf: string,
  fields: { name: string; bytes: Uint8Array; version?: string; note?: string },
  ip = TEST_IP,
) {
  return patchEndpoint({ request: uploadRequest(cookie, csrf, fields, ip), env, params: {} });
}

async function stageOk(
  env: ReturnType<typeof makeEnv>,
  cookie: string,
  csrf: string,
  fields: { name: string; bytes: Uint8Array; version?: string; note?: string },
  ip = TEST_IP,
) {
  const res = await stage(env, cookie, csrf, fields, ip);
  const text = await res.text();
  assert.equal(res.status, 201, text);
  return (JSON.parse(text) as { patch: Record<string, unknown> }).patch;
}

function fetchPatch(env: ReturnType<typeof makeEnv>, cookie: string, id: string, ip = TEST_IP) {
  return patchEndpoint({
    request: get(`/api/superadmin/patch?id=${encodeURIComponent(id)}`, { Cookie: cookie }, ip),
    env,
    params: {},
  });
}

function applyVersion(env: ReturnType<typeof makeEnv>, cookie: string, csrf: string, patchId: string, ip = TEST_IP) {
  return versionEndpoint({
    request: post("/api/superadmin/version", { action: "apply", patchId }, { Cookie: cookie, "X-CSRF-Token": csrf }, ip),
    env,
    params: {},
  });
}

function rollbackVersion(env: ReturnType<typeof makeEnv>, cookie: string, csrf: string, ip = TEST_IP) {
  return versionEndpoint({
    request: post("/api/superadmin/version", { action: "rollback" }, { Cookie: cookie, "X-CSRF-Token": csrf }, ip),
    env,
    params: {},
  });
}

function rollbackSite(env: ReturnType<typeof makeEnv>, cookie: string, csrf: string, payload: unknown = {}, ip = TEST_IP) {
  return rollbackEndpoint({
    request: post("/api/superadmin/rollback", payload, { Cookie: cookie, "X-CSRF-Token": csrf }, ip),
    env,
    params: {},
  });
}

function getVersions(env: ReturnType<typeof makeEnv>, cookie: string, ip = TEST_IP) {
  return versionsEndpoint({ request: get("/api/superadmin/versions", { Cookie: cookie }, ip), env, params: {} });
}

/** The three variables, all valid, so a test can turn the feature on. */
function deployEnv() {
  return {
    SUPER_ADMIN_DEPLOY_TOKEN: "deploy-token-for-tests-0123456789",
    SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    SUPER_ADMIN_PAGES_PROJECT: "irfanpdf",
  };
}

const DEPLOY_A = "aaaaaaaa-0000-4000-8000-000000000001";
const DEPLOY_B = "bbbbbbbb-0000-4000-8000-000000000002";
const DEPLOY_C = "cccccccc-0000-4000-8000-000000000003";

function cfDeployment(id: string, commit: string, createdOn: string): Record<string, unknown> {
  return {
    id,
    short_id: id.slice(0, 8),
    environment: "production",
    created_on: createdOn,
    url: `https://${id.slice(0, 8)}.irfanpdf.pages.dev`,
    latest_stage: { name: "deploy", status: "success" },
    deployment_trigger: { type: "github:push", metadata: { branch: "main", commit_hash: commit } },
  };
}

/** A stub Cloudflare that records what it was asked to do. */
function stubCloudflare(
  options: {
    deployments?: Record<string, unknown>[];
    rollbackOk?: boolean;
    rollbackResult?: Record<string, unknown> | null;
    rollbackErrors?: { code: number; message: string }[];
  } = {},
): { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl: FetchLike = async (url, init = {}) => {
    calls.push({ url, init });
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
    if (url.includes("/rollback")) {
      if (options.rollbackOk === false) {
        return json({ success: false, errors: options.rollbackErrors ?? [{ code: 1000, message: "nope" }], result: null }, 400);
      }
      return json({
        success: true,
        errors: [],
        result: options.rollbackResult ?? cfDeployment(DEPLOY_C, "feedbee", "2026-12-11T00:00:00Z"),
      });
    }
    return json({ success: true, errors: [], result: options.deployments ?? [] });
  };
  setDeployFetchForTests(impl);
  return { calls };
}

/* ------------------------------------------------------- anonymous/CSRF */

test("every phase-4 route refuses an anonymous caller", async () => {
  const env = makeEnv();

  const anon: [string, Response][] = [
    ["versions", await getVersions(env, "")],
    ["patch upload", await stage(env, "", "", { name: "p.zip", bytes: makeZip([{ name: "a.txt" }]) })],
    ["patch download", await fetchPatch(env, "", "not-used")],
    [
      "version apply",
      await versionEndpoint({
        request: post("/api/superadmin/version", { action: "apply" }),
        env,
        params: {},
      }),
    ],
    ["live rollback", await rollbackSite(env, "", "")],
  ];

  for (const [label, res] of anon) {
    assert.equal(res.status, 401, `${label} should be 401, got ${res.status}`);
    assert.equal((await body(res)).error, "access_denied", label);
  }
});

test("wrong methods answer 405 with an Allow header; state changes need CSRF", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);

  const wrongOnVersions = await versionsEndpoint({
    request: new Request("https://irfanpdf.pages.dev/api/superadmin/versions", {
      method: "POST",
      headers: { Cookie: cookie, "CF-Connecting-IP": TEST_IP },
      body: "{}",
    }),
    env,
    params: {},
  });
  assert.equal(wrongOnVersions.status, 405);
  assert.equal(wrongOnVersions.headers.get("allow"), "GET");

  for (const endpoint of [versionEndpoint, rollbackEndpoint]) {
    const res = await endpoint({
      request: get("/api/superadmin/whatever", { Cookie: cookie }),
      env,
      params: {},
    });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("allow"), "POST");
  }

  const noCsrf = await versionEndpoint({
    request: post("/api/superadmin/version", { action: "rollback" }, { Cookie: cookie }),
    env,
    params: {},
  });
  assert.equal(noCsrf.status, 403);
  assert.equal((await body(noCsrf)).error, "csrf_failed");

  const noCsrfSite = await rollbackSite(env, cookie, "");
  assert.equal(noCsrfSite.status, 403);
  assert.equal((await body(noCsrfSite)).error, "csrf_failed");
});

/* ---------------------------------------------------------- ZIP checks */

test("validateZip accepts a real archive and refuses everything else", () => {
  const two = makeZip([
    { name: "index.html", data: "<h1>hi</h1>" },
    { name: "dir/app.js", data: "console.log(1)" },
  ]);
  const checked = validateZip(two);
  assert.equal(checked.ok, true);
  if (checked.ok) assert.equal(checked.entries, 2);

  const empty = validateZip(makeZip([]));
  assert.equal(empty.ok, true);

  const notZip = validateZip(new TextEncoder().encode("this is definitely not a zip file at all"));
  assert.equal(notZip.ok, false);

  const truncated = validateZip(two.subarray(0, two.length - 8));
  assert.equal(truncated.ok, false);

  const tooSmall = validateZip(new Uint8Array(4));
  assert.equal(tooSmall.ok, false);

  // A ZIP64 sentinel (0xFFFF entries) must be refused rather than walked.
  const zip64 = Uint8Array.from(two);
  const eocdAt = zip64.length - 22;
  const dv = new DataView(zip64.buffer);
  dv.setUint16(eocdAt + 8, 0xffff, true);
  dv.setUint16(eocdAt + 10, 0xffff, true);
  const sentinel = validateZip(zip64);
  assert.equal(sentinel.ok, false);
  if (!sentinel.ok) assert.match(sentinel.reason, /65535 entries|declares/);

  // Declared central directory pointing past the file.
  const lying = Uint8Array.from(two);
  const dv2 = new DataView(lying.buffer);
  dv2.setUint32(lying.length - 22 + 16, lying.length * 2, true);
  const past = validateZip(lying);
  assert.equal(past.ok, false);
});

/* ------------------------------------------------------------- uploads */

test("an upload stores the exact bytes it hashed, and records one audit entry", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);

  const zip = makeZip([{ name: "readme.txt", data: "phase four" }]);
  const record = await stageOk(env, cookie, csrf, { name: "patch-1.8.1.zip", bytes: zip, version: "1.8.1", note: "first" });

  assert.equal(record.name, "patch-1.8.1.zip");
  assert.equal(record.version, "1.8.1");
  assert.equal(record.bytes, zip.length);
  assert.equal(record.entries, 1);
  assert.equal(record.stored, true);
  assert.equal(record.sha256, await sha256BytesHex(zip));
  assert.equal(record.note, "first");

  // The bytes in KV are the bytes we uploaded, base64-encoded.
  const stored = await env.ADMIN_STORE!.get(patchDataKey(String(record.id)));
  assert.ok(stored, "the patch bytes must be in KV");
  assert.deepEqual(base64ToBytes(stored), zip);

  const index = await loadPatchIndex(env);
  assert.equal(index.length, 1);
  assert.equal(index[0].id, record.id);

  const log = await loadAudit(env, { days: 1, limit: 10 });
  const uploaded = log.events.find((e) => e.type === "patch_uploaded");
  assert.ok(uploaded, "patch_uploaded must be in the log");
  assert.match(String(uploaded.detail), /patch-1\.8\.1\.zip as 1\.8\.1/);
});

test("an upload is refused before anything is written", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);
  const zip = makeZip([{ name: "a.txt" }]);

  const noVersion = await stage(env, cookie, csrf, { name: "p.zip", bytes: zip });
  assert.equal(noVersion.status, 400);
  assert.equal((await body(noVersion)).error, "bad_version");

  const badVersion = await stage(env, cookie, csrf, { name: "p.zip", bytes: zip, version: "not a version!" });
  assert.equal(badVersion.status, 400);
  assert.equal((await body(badVersion)).error, "bad_version");

  const notAZip = await stage(env, cookie, csrf, { name: "p.zip", bytes: new TextEncoder().encode("hello"), version: "1.0" });
  assert.equal(notAZip.status, 400);
  assert.equal((await body(notAZip)).error, "bad_zip");

  const wrongExtension = await stage(env, cookie, csrf, { name: "p.tar", bytes: zip, version: "1.0" });
  assert.equal(wrongExtension.status, 400);
  assert.equal((await body(wrongExtension)).error, "bad_zip");

  const oversized = await stage(env, cookie, csrf, {
    name: "big.zip",
    bytes: new Uint8Array(2 * 1024 * 1024 + 1),
    version: "1.0",
  });
  assert.equal(oversized.status, 413);
  assert.equal((await body(oversized)).error, "patch_too_large");

  // Path-shaped names are sanitised to a bare file name. Its own address:
  // the five refusals above already spent this one's upload allowance.
  const pathy = await stageOk(
    env,
    cookie,
    csrf,
    { name: "../../evil.zip", bytes: zip, version: "1.0" },
    "198.51.100.80",
  );
  assert.equal(pathy.name, "evil.zip");

  assert.equal((await loadPatchIndex(env)).length, 1, "only the accepted upload is recorded");
});

test("uploads are rate limited per address", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);
  const zip = makeZip([{ name: "a.txt" }]);

  let last: Response | null = null;
  for (let i = 0; i < 6; i++) {
    last = await stage(env, cookie, csrf, { name: `p${i}.zip`, bytes: zip, version: "1.0" }, "198.51.100.7");
    if (last.status === 429) break;
  }
  assert.ok(last);
  assert.equal(last.status, 429, "the sixth upload from one address must be refused");
  assert.equal((await body(last)).error, "rate_limited");
});

/* ------------------------------------------------------------ downloads */

test("a download returns the stored bytes and re-checks the checksum first", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);
  const zip = makeZip([{ name: "a.txt", data: "content" }]);
  const record = await stageOk(env, cookie, csrf, { name: "p.zip", bytes: zip, version: "2.0" });

  const res = await fetchPatch(env, cookie, String(record.id));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/zip");
  assert.match(res.headers.get("content-disposition") ?? "", /attachment; filename="p.zip"/);
  assert.equal(res.headers.get("cache-control"), "no-store, max-age=0");
  assert.equal(res.headers.get("x-patch-sha256"), record.sha256);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), zip);

  const log = await loadAudit(env, { days: 1, limit: 10 });
  assert.ok(log.events.some((e) => e.type === "patch_downloaded"));

  const unknown = await fetchPatch(env, cookie, "11111111-2222-4333-8444-555555555555");
  assert.equal(unknown.status, 404);
  assert.equal((await body(unknown)).error, "patch_not_found");

  const malformed = await fetchPatch(env, cookie, "not-a-uuid");
  assert.equal(malformed.status, 400);
});

test("tampered bytes are refused with 500 instead of being served", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);
  const zip = makeZip([{ name: "a.txt", data: "original" }]);
  const record = await stageOk(env, cookie, csrf, { name: "p.zip", bytes: zip, version: "2.0" });

  // Swap the stored value for something else of the SAME length, so the
  // length check alone would not catch it - only the hash does.
  const evil = makeZip([{ name: "a.txt", data: "tampered" }]);
  assert.equal(evil.length, zip.length);
  await env.ADMIN_STORE!.put(patchDataKey(String(record.id)), bytesToBase64(evil));

  const res = await fetchPatch(env, cookie, String(record.id));
  assert.equal(res.status, 500);
  assert.equal((await body(res)).error, "patch_corrupt");

  const log = await loadAudit(env, { days: 1, limit: 10 });
  const entry = log.events.find((e) => e.type === "patch_downloaded");
  assert.match(String(entry?.detail), /REFUSED/);
});

test("the byte budget releases the oldest copy but keeps its metadata", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);
  const zip = makeZip([{ name: "a.txt" }]);

  let firstId = "";
  // One address would hit the upload rate limit, so each upload uses its own.
  for (let i = 0; i < MAX_STORED_PATCHES + 1; i++) {
    const record = await stageOk(
      env,
      cookie,
      csrf,
      { name: `p${i}.zip`, bytes: zip, version: `1.0.${i}` },
      `198.51.100.${i + 1}`,
    );
    if (i === 0) firstId = String(record.id);
  }

  const index = await loadPatchIndex(env);
  assert.equal(index.length, MAX_STORED_PATCHES + 1);

  const oldest = index.find((p) => p.id === firstId);
  assert.ok(oldest, "the first patch must still be listed");
  assert.equal(oldest.stored, false, "its bytes should have been released");
  assert.equal(await env.ADMIN_STORE!.get(patchDataKey(firstId)), null, "its bytes must be gone from KV");

  const newestStored = index.filter((p) => p.stored);
  assert.equal(newestStored.length, MAX_STORED_PATCHES);

  const refused = await fetchPatch(env, cookie, firstId, "198.51.100.99");
  assert.equal(refused.status, 404);
  assert.equal((await body(refused)).error, "patch_not_stored");
});

/* ------------------------------------------------- one row per file name */

test("staging the same file name replaces the earlier row instead of duplicating it", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);

  const first = makeZip([{ name: "a.txt", data: "first cut" }]);
  const second = makeZip([{ name: "a.txt", data: "second cut" }]);

  const a = await stageOk(env, cookie, csrf, { name: "hotfix.zip", bytes: first, version: "1.8.1" }, "198.51.100.11");
  const res = await stage(env, cookie, csrf, { name: "hotfix.zip", bytes: second, version: "1.8.1-2" }, "198.51.100.12");
  const text = await res.text();
  assert.equal(res.status, 201, text);
  const payload = JSON.parse(text) as { patch: { id: string; sha256: string }; replaced: number };
  assert.equal(payload.replaced, 1, "the response must say it replaced the earlier upload");

  const index = await loadPatchIndex(env);
  const rows = index.filter((p) => p.name === "hotfix.zip");
  assert.equal(rows.length, 1, "one row per file name");
  assert.equal(rows[0].id, payload.patch.id);
  assert.equal(rows[0].sha256, await sha256BytesHex(second));

  // The replaced row is gone from the index, and so are its bytes: nothing
  // may promise a download of a copy that no longer exists.
  assert.equal(index.some((p) => p.id === a.id), false, "the older row must be gone");
  assert.equal(await env.ADMIN_STORE!.get(patchDataKey(String(a.id))), null, "the replaced bytes must be released");

  const served = await fetchPatch(env, cookie, payload.patch.id, "198.51.100.12");
  assert.equal(served.status, 200);
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), second);

  const gone = await fetchPatch(env, cookie, String(a.id), "198.51.100.11");
  assert.equal(gone.status, 404, "the replaced id must not resolve to anything");
  assert.equal((await body(gone)).error, "patch_not_found");

  const log = await loadAudit(env, { days: 1, limit: 30 });
  assert.ok(
    log.events.some((e) => e.type === "patch_uploaded" && /replaced 1 earlier upload/.test(e.detail ?? "")),
    "the replacement must be on the activity record",
  );
});

test("an upload never rewrites the row the registry points at", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);

  const v1 = makeZip([{ name: "a.txt", data: "one" }]);
  const v2 = makeZip([{ name: "a.txt", data: "two" }]);

  const current = await stageOk(env, cookie, csrf, { name: "release.zip", bytes: v1, version: "1.0" }, "198.51.100.21");
  const applied = await applyVersion(env, cookie, csrf, String(current.id), "198.51.100.21");
  assert.equal(applied.status, 200, await applied.text());

  const candidate = await stageOk(
    env,
    cookie,
    csrf,
    { name: "release.zip", bytes: v2, version: "1.1" },
    "198.51.100.22",
  );

  const index = await loadPatchIndex(env);
  const rows = index.filter((p) => p.name === "release.zip");
  assert.equal(rows.length, 2, "the current row is kept and the new upload becomes a second row");
  assert.ok(rows.some((p) => p.id === current.id), "the current row must survive its own name being re-staged");
  assert.ok(rows.some((p) => p.id === candidate.id));

  // The current row's bytes are untouched, and the registry still points at it.
  const stillThere = await fetchPatch(env, cookie, String(current.id), "198.51.100.21");
  assert.equal(stillThere.status, 200);
  assert.deepEqual(new Uint8Array(await stillThere.arrayBuffer()), v1);

  const registry = await loadRegistry(env);
  assert.equal(registry.current?.patchId, current.id, "the pointer must not move because of an upload");
});

/* ----------------------------------------------------------- registry */

test("the registry only points at stored patches, and rollback moves it back", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);

  // Nothing applied yet: rolling back is refused, not faked.
  const early = await rollbackVersion(env, cookie, csrf);
  assert.equal(early.status, 409);
  assert.equal((await body(early)).error, "nothing_to_roll_back");

  const zip = makeZip([{ name: "a.txt" }]);
  const one = await stageOk(env, cookie, csrf, { name: "one.zip", bytes: zip, version: "1.8.1" });
  const two = await stageOk(env, cookie, csrf, { name: "two.zip", bytes: zip, version: "1.8.2" }, "198.51.100.50");

  const unknown = await applyVersion(env, cookie, csrf, "11111111-2222-4333-8444-555555555555");
  assert.equal(unknown.status, 404);

  const malformed = await applyVersion(env, cookie, csrf, "nope");
  assert.equal(malformed.status, 400);

  const first = await applyVersion(env, cookie, csrf, String(one.id));
  assert.equal(first.status, 200);
  let registry = await loadRegistry(env);
  assert.equal(registry.current?.version, "1.8.1");
  assert.equal(registry.current?.patchId, one.id);
  assert.equal(registry.history.length, 0);

  // Applying the same patch again is refused.
  const again = await applyVersion(env, cookie, csrf, String(one.id));
  assert.equal(again.status, 409);
  assert.equal((await body(again)).error, "already_current");

  const second = await applyVersion(env, cookie, csrf, String(two.id));
  assert.equal(second.status, 200);
  registry = await loadRegistry(env);
  assert.equal(registry.current?.version, "1.8.2");
  assert.equal(registry.history.length, 1);
  assert.equal(registry.history[0].version, "1.8.1");

  const rolled = await rollbackVersion(env, cookie, csrf);
  assert.equal(rolled.status, 200);
  registry = await loadRegistry(env);
  assert.equal(registry.current?.version, "1.8.1", "rollback must return to the previous version");
  assert.equal(registry.history[0].version, "1.8.2", "what we left is kept, so the rollback is reversible");

  const log = await loadAudit(env, { days: 1, limit: 20 });
  const changes = log.events.filter((e) => e.type === "version_changed");
  assert.equal(changes.length, 3, "two applies and one rollback are all recorded");

  // Content, not position: three of these can share one millisecond, and a
  // stable sort then keeps write order - so "the newest is at index 0" is
  // not a fact this assertion may depend on. The ordering property of the
  // log itself is checked separately, below.
  const details = changes.map((e) => String(e.detail));
  assert.ok(details.some((d) => /applied one\.zip as 1\.8\.1 \(registry was empty\)/.test(d)));
  assert.ok(details.some((d) => /applied two\.zip as 1\.8\.2 \(was 1\.8\.1\)/.test(d)));
  assert.ok(details.some((d) => /rolled back: 1\.8\.2 -> 1\.8\.1/.test(d)));
  for (let i = 1; i < changes.length; i++) {
    assert.ok(changes[i - 1].at >= changes[i].at, "the log is returned newest first");
  }
});

/* ------------------------------------------------- versions endpoint */

test("GET /versions reports the runtime facts, the registry and the patch rows", async () => {
  const env = makeEnv({
    CF_PAGES_COMMIT_SHA: "abc123def4567890",
    CF_PAGES_BRANCH: "main",
    CF_PAGES_URL: "https://irfanpdf.pages.dev",
  });
  const { cookie, csrf } = await signedIn(env);

  const zip = makeZip([{ name: "a.txt" }]);
  await stageOk(env, cookie, csrf, { name: "p.zip", bytes: zip, version: "1.9.0" });

  const res = await getVersions(env, cookie);
  assert.equal(res.status, 200);
  const payload = (await body(res)) as {
    runtime: { commit: string | null; branch: string | null; url: string | null };
    registry: { current: unknown };
    patches: { name: string; sha256: string }[];
    deploy: { configured: boolean; missing: string[] };
    limits: { maxPatchBytes: number; maxStoredPatches: number };
    generatedAt: string;
  };

  assert.equal(payload.runtime.commit, "abc123def4567890");
  assert.equal(payload.runtime.branch, "main");
  assert.equal(payload.runtime.url, "https://irfanpdf.pages.dev");
  assert.equal(payload.registry.current, null);
  assert.equal(payload.patches.length, 1);
  assert.equal(payload.patches[0].name, "p.zip");
  assert.equal(payload.limits.maxPatchBytes, 2 * 1024 * 1024);
  assert.equal(payload.limits.maxStoredPatches, MAX_STORED_PATCHES);
  assert.ok(Number.isFinite(Date.parse(payload.generatedAt)));

  // Without CF_PAGES_* (local dev) the facts are null, not invented.
  const bare = makeEnv();
  const bareSession = await signedIn(bare);
  const bareRes = await getVersions(bare, bareSession.cookie, "198.51.100.60");
  const barePayload = (await body(bareRes)) as { runtime: { commit: string | null } };
  assert.equal(barePayload.runtime.commit, null);
});

/* --------------------------------------------------- live-site rollback */

test("live rollback refuses cleanly while unconfigured, naming what is missing", async () => {
  const env = makeEnv();
  const { cookie, csrf } = await signedIn(env);

  const missing = missingDeployVars(env);
  assert.deepEqual(missing, [
    "SUPER_ADMIN_DEPLOY_TOKEN",
    "SUPER_ADMIN_CLOUDFLARE_ACCOUNT_ID",
    "SUPER_ADMIN_PAGES_PROJECT",
  ]);

  const res = await rollbackSite(env, cookie, csrf);
  assert.equal(res.status, 503);
  const payload = await body(res);
  assert.equal(payload.error, "deploy_not_configured");
  for (const name of missing) assert.match(String(payload.message), new RegExp(name));

  // The versions endpoint says the same thing, so the panel can hide the
  // button instead of offering one that would answer 503.
  const versions = await getVersions(env, cookie, "198.51.100.61");
  const block = ((await body(versions)).deploy ?? {}) as { configured: boolean; missing: string[] };
  assert.equal(block.configured, false);
  assert.deepEqual(block.missing, missing);

  // A half-configured project is still unconfigured.
  const partial = makeEnv({ SUPER_ADMIN_DEPLOY_TOKEN: "x".repeat(40) });
  assert.equal(missingDeployVars(partial).length, 2);
});

test("live rollback rolls to the previous production deployment and records it", async () => {
  const env = makeEnv(deployEnv());
  const { cookie, csrf } = await signedIn(env);

  const { calls } = stubCloudflare({
    deployments: [
      cfDeployment(DEPLOY_A, "aaa1111", "2026-12-11T09:00:00Z"),
      cfDeployment(DEPLOY_B, "bbb2222", "2026-12-10T09:00:00Z"),
      { ...cfDeployment(DEPLOY_C, "ccc3333", "2026-12-09T09:00:00Z"), environment: "preview" },
    ],
  });

  const res = await rollbackSite(env, cookie, csrf);
  assert.equal(res.status, 200);
  const payload = (await body(res)) as {
    from: { id: string; shortId: string };
    to: { id: string };
    deployment: { shortId: string };
  };
  assert.equal(payload.from.id, DEPLOY_A, "the live deployment is the newest production one");
  assert.equal(payload.to.id, DEPLOY_B, "the target is the previous production one");
  assert.equal(payload.deployment.shortId, DEPLOY_C.slice(0, 8));
  assert.ok(
    !JSON.stringify(payload).includes("deploy-token-for-tests"),
    "the token must never be echoed",
  );

  // The exact documented request, with the bearer token and no other call.
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/accounts\/0123456789abcdef0123456789abcdef\/pages\/projects\/irfanpdf\/deployments\?per_page=25$/);
  assert.match(calls[1].url, /\/deployments\/bbbbbbbb-0000-4000-8000-000000000002\/rollback$/);
  assert.equal(calls[1].init.method, "POST");
  const headers = calls[1].init.headers as Record<string, string>;
  assert.equal(headers.Authorization, "Bearer deploy-token-for-tests-0123456789");

  const log = await loadAudit(env, { days: 1, limit: 10 });
  const applied = log.events.find((e) => e.type === "deployment_rolled_back");
  assert.ok(applied, "a successful rollback must be logged");
  assert.match(String(applied.detail), /aaaaaaaa -> bbbbbbbb/);
});

test("live rollback accepts an id only from the project's own production list", async () => {
  const env = makeEnv(deployEnv());
  const { cookie, csrf } = await signedIn(env);

  stubCloudflare({
    deployments: [
      cfDeployment(DEPLOY_A, "aaa1111", "2026-12-11T09:00:00Z"),
      cfDeployment(DEPLOY_B, "bbb2222", "2026-12-10T09:00:00Z"),
    ],
  });

  // Each probe uses its own address: the rate limit is spent by every
  // attempt (it is checked before the body is parsed, on purpose), so four
  // calls from one address would answer 429 before reaching this logic.
  const madeUp = await rollbackSite(
    env,
    cookie,
    csrf,
    { deploymentId: "99999999-9999-4999-8999-999999999999" },
    "198.51.100.81",
  );
  assert.equal(madeUp.status, 400);
  assert.equal((await body(madeUp)).error, "deployment_not_found");

  const malformed = await rollbackSite(env, cookie, csrf, { deploymentId: "not-a-uuid" }, "198.51.100.82");
  assert.equal(malformed.status, 400);
  assert.equal((await body(malformed)).error, "bad_deployment");

  const live = await rollbackSite(env, cookie, csrf, { deploymentId: DEPLOY_A }, "198.51.100.83");
  assert.equal(live.status, 409);
  assert.equal((await body(live)).error, "nothing_to_roll_back");

  const explicit = await rollbackSite(env, cookie, csrf, { deploymentId: DEPLOY_B });
  assert.equal(explicit.status, 200, JSON.stringify(await body(explicit)));
});

test("live rollback reports Cloudflare's refusal instead of claiming success", async () => {
  const env = makeEnv(deployEnv());
  const { cookie, csrf } = await signedIn(env);

  stubCloudflare({
    deployments: [
      cfDeployment(DEPLOY_A, "aaa1111", "2026-12-11T09:00:00Z"),
      cfDeployment(DEPLOY_B, "bbb2222", "2026-12-10T09:00:00Z"),
    ],
    rollbackOk: false,
    rollbackErrors: [{ code: 9109, message: "Invalid access token" }],
  });

  const res = await rollbackSite(env, cookie, csrf);
  assert.equal(res.status, 502);
  const payload = await body(res);
  assert.equal(payload.error, "deploy_api_failed");
  assert.match(String(payload.message), /Invalid access token/);

  const log = await loadAudit(env, { days: 1, limit: 10 });
  const failed = log.events.find((e) => e.type === "deployment_rollback_failed");
  assert.ok(failed, "a refused rollback must be logged");
  assert.match(String(failed.detail), /refused: Invalid access token/);
});

test("live rollback with nothing to return to answers 409, not success", async () => {
  const env = makeEnv(deployEnv());
  const { cookie, csrf } = await signedIn(env);

  stubCloudflare({ deployments: [cfDeployment(DEPLOY_A, "aaa1111", "2026-12-11T09:00:00Z")] });
  const single = await rollbackSite(env, cookie, csrf);
  assert.equal(single.status, 409);
  assert.equal((await body(single)).error, "nothing_to_roll_back");

  setDeployFetchForTests(null);
  stubCloudflare({ deployments: [] });
  const none = await rollbackSite(env, cookie, csrf, {}, "198.51.100.70");
  assert.equal(none.status, 409);

  // The versions endpoint surfaces the same facts for the panel.
  const versions = await getVersions(env, cookie, "198.51.100.71");
  const block = ((await body(versions)).deploy ?? {}) as {
    configured: boolean;
    reachable: boolean;
    current: { id: string } | null;
    previous: { id: string } | null;
    production: unknown[];
  };
  assert.equal(block.configured, true);
  assert.equal(block.reachable, true);
  assert.equal(block.current, null, "no successful production deployment means no live one to show");
  assert.equal(block.production.length, 0);
});

test("the versions endpoint reports an unreachable Cloudflare rather than hiding it", async () => {
  const env = makeEnv(deployEnv());
  const { cookie, csrf } = await signedIn(env);

  setDeployFetchForTests(async () => {
    throw new Error("network down");
  });

  const res = await getVersions(env, cookie, "198.51.100.72");
  assert.equal(res.status, 200, "the panel still loads; only the deploy block degrades");
  const block = ((await body(res)).deploy ?? {}) as { configured: boolean; reachable: boolean; error: string | null };
  assert.equal(block.configured, true);
  assert.equal(block.reachable, false);
  assert.match(String(block.error), /network down/);
});
