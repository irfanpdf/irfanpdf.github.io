/* Session tokens: signing, verification, expiry and cookie shape. */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  SESSION_COOKIE,
  clearSessionCookie,
  csrfTokenFor,
  readCookie,
  requestHasValidCsrf,
  sessionCookie,
  sessionFromRequest,
  signSession,
  verifySession,
} from "../../functions/lib/session.ts";
import { resetIsolateState, TEST_SECRET } from "./helpers.ts";

beforeEach(resetIsolateState);

const CLAIM = { sub: "superadmin", role: "superadmin" as const, epoch: 1 };

test("a signed session verifies and carries its claims", async () => {
  const { token, payload } = await signSession(CLAIM, TEST_SECRET, 3600);
  const now = payload.iat;
  const verified = await verifySession(token, TEST_SECRET, now);

  assert.ok(verified, "token must verify");
  assert.equal(verified.sub, "superadmin");
  assert.equal(verified.role, "superadmin");
  assert.equal(verified.epoch, 1);
  assert.equal(verified.exp, now + 3600);
  assert.ok(verified.jti.length > 0);
});

test("an expired session fails even though the signature is valid", async () => {
  const { token, payload } = await signSession(CLAIM, TEST_SECRET, 3600);
  assert.ok(await verifySession(token, TEST_SECRET, payload.exp - 1), "valid one second before expiry");
  assert.equal(await verifySession(token, TEST_SECRET, payload.exp), null, "expires at exp, not after");
  assert.equal(await verifySession(token, TEST_SECRET, payload.exp + 1), null);
});

test("a tampered token fails", async () => {
  const { token } = await signSession(CLAIM, TEST_SECRET, 3600);
  const [body, signature] = token.split(".");

  // Flip a character inside the payload: signature no longer matches.
  const flipped = body.slice(0, -1) + (body.endsWith("A") ? "B" : "A");
  assert.equal(await verifySession(`${flipped}.${signature}`, TEST_SECRET), null);

  // Flip a character inside the signature.
  const badSig = signature.slice(0, -1) + (signature.endsWith("a") ? "b" : "a");
  assert.equal(await verifySession(`${body}.${badSig}`, TEST_SECRET), null);

  // Signed with a different secret entirely.
  const other = await signSession(CLAIM, "some-other-secret-of-adequate-length-here", 3600);
  assert.equal(await verifySession(other.token, TEST_SECRET), null);
});

test("malformed tokens are rejected, not thrown", async () => {
  for (const bad of [null, undefined, "", "no-dot", ".leading", "trailing.", 42 as unknown as string]) {
    assert.equal(await verifySession(bad as string, TEST_SECRET), null, `rejects ${String(bad)}`);
  }
});

test("a claim shape the server would not issue is rejected", async () => {
  // Correctly signed, but not something this server produces: proves the
  // validator checks contents and not only the signature.
  const forged = await signSession({ sub: "someone-else", role: "superadmin", epoch: 1 }, TEST_SECRET, 3600);
  assert.equal(await verifySession(forged.token, TEST_SECRET), null, "wrong subject");
});

test("cookie helpers produce a __Host- cookie with the right attributes", async () => {
  const { token } = await signSession(CLAIM, TEST_SECRET, 3600);
  const cookie = sessionCookie(token, 3600);

  assert.ok(cookie.startsWith(`${SESSION_COOKIE}=`), "uses the __Host- prefixed name");
  assert.equal(SESSION_COOKIE, "__Host-ipdf_sa");
  assert.match(cookie, /Path=\//);
  assert.match(cookie, /Max-Age=3600/);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  assert.ok(!/Domain=/.test(cookie), "__Host- forbids Domain");

  assert.match(clearSessionCookie(), /Max-Age=0/);
});

test("readCookie finds one cookie among many", () => {
  assert.equal(readCookie("a=1; b=2; c=3", "b"), "2");
  assert.equal(readCookie("  spaced = value  ", "spaced"), "value");
  assert.equal(readCookie("a=1", "missing"), null);
  assert.equal(readCookie(null, "a"), null);
  assert.equal(readCookie("novalue", "novalue"), null);
});

test("sessionFromRequest reads the session out of a real Request", async () => {
  const { token } = await signSession(CLAIM, TEST_SECRET, 3600);
  const request = new Request("https://irfanpdf.pages.dev/x", {
    headers: { Cookie: `${SESSION_COOKIE}=${token}; other=1` },
  });
  const session = await sessionFromRequest(request, TEST_SECRET);
  assert.ok(session);
  assert.equal(session.epoch, 1);

  const anonymous = new Request("https://irfanpdf.pages.dev/x");
  assert.equal(await sessionFromRequest(anonymous, TEST_SECRET), null);
});

test("the CSRF token is bound to one session and checked from the header", async () => {
  const a = await signSession(CLAIM, TEST_SECRET, 3600);
  const b = await signSession(CLAIM, TEST_SECRET, 3600);

  const tokenA = await csrfTokenFor(a.payload, TEST_SECRET);
  assert.equal(tokenA, await csrfTokenFor(a.payload, TEST_SECRET), "stable for the same session");
  assert.notEqual(tokenA, await csrfTokenFor(b.payload, TEST_SECRET), "differs between sessions");
  assert.notEqual(tokenA, a.token, "not the session token itself");

  const withHeader = new Request("https://irfanpdf.pages.dev/x", {
    method: "POST",
    headers: { "X-CSRF-Token": tokenA },
  });
  assert.equal(await requestHasValidCsrf(withHeader, a.payload, TEST_SECRET), true);
  assert.equal(await requestHasValidCsrf(withHeader, b.payload, TEST_SECRET), false, "wrong session's token");

  const without = new Request("https://irfanpdf.pages.dev/x", { method: "POST" });
  assert.equal(await requestHasValidCsrf(without, a.payload, TEST_SECRET), false);
});
