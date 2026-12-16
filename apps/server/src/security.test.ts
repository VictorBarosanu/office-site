// apps/server/src/security.test.ts — the headers every answer carries, CORS, and Better Auth's origin check
import { beforeAll, expect, test } from "bun:test";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { WEB } from "./auth";
import { app } from "./index";
import { cookieOf, IRINA, PASSWORD, signIn, verifyEveryone } from "./testing";

const EVIL = "http://evil.example";
// the docs page's one inline script, the one its CSP names by hash
const INLINE_SCRIPT = /<script type="text\/javascript">([\s\S]*?)<\/script>/;

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
});

test("every answer carries the security headers", async () => {
  const res = await app.request("/api/status");
  const csp = res.headers.get("content-security-policy");
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  // a page of the site too, not only the API
  expect((await app.request("/")).headers.get("x-frame-options")).toBe("DENY");
});

test("the docs page runs Scalar's pinned script and its own inline one, nothing else", async () => {
  const res = await app.request("/api/docs");
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(csp).toContain(
    "script-src https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.82.0 "
  );
  // the hash in the CSP is the hash of the inline script the page really has
  const inline = (await res.text()).match(INLINE_SCRIPT)?.[1];
  const hash = new Bun.CryptoHasher("sha256").update(inline ?? "");
  expect(csp).toContain(`'sha256-${hash.digest("base64")}'`);
});

const preflight = (origin: string) =>
  app.request("/api/buildings", {
    headers: { "Access-Control-Request-Method": "POST", Origin: origin },
    method: "OPTIONS",
  });

test("a preflight from the web app is answered; from another origin, it is not", async () => {
  const ours = await preflight(WEB);
  expect(ours.headers.get("access-control-allow-origin")).toBe(WEB);
  expect(ours.headers.get("access-control-allow-credentials")).toBe("true");
  const theirs = await preflight(EVIL);
  expect(theirs.headers.get("access-control-allow-origin")).toBeNull();
});

const fromOrigin = (path: string, origin: string, init: RequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: { ...init.headers, Origin: origin },
    method: "POST",
  });

test("Better Auth refuses a sign-in, and a POST with the cookie, from another origin", async () => {
  const body = JSON.stringify({ email: IRINA, password: PASSWORD });
  const json = { "Content-Type": "application/json" };
  const signInThere = await fromOrigin("/api/auth/sign-in/email", EVIL, {
    body,
    headers: json,
  });
  expect(signInThere.status).toBe(403);
  expect(signInThere.headers.getSetCookie()).toEqual([]);
  // another site's page, with Irina's cookie on the request: no sign-out for it
  const cookie = cookieOf(await signIn(IRINA));
  const signOutThere = await fromOrigin("/api/auth/sign-out", EVIL, {
    headers: { Cookie: cookie },
  });
  expect(signOutThere.status).toBe(403);
  const signOutHere = await fromOrigin("/api/auth/sign-out", WEB, {
    headers: { Cookie: cookie },
  });
  expect(signOutHere.status).toBe(200);
});

test("a form-like POST with the cookie, from another origin, is refused by our own routes too", async () => {
  const cookie = cookieOf(await signIn(IRINA));
  // text/plain and multipart: a page anywhere can send these with no preflight
  const plain = (origin: string) =>
    fromOrigin("/api/buildings", origin, {
      body: JSON.stringify({ label: "Not from us 1" }),
      headers: { "Content-Type": "text/plain", Cookie: cookie },
    });
  const form = new FormData();
  form.append("label", "Not from us 2");
  const multipart = await fromOrigin("/api/buildings", EVIL, {
    body: form,
    headers: { Cookie: cookie },
  });
  expect((await plain(EVIL)).status).toBe(403);
  expect(multipart.status).toBe(403);
  // the same request from the web app passes (and the route reads it as JSON)
  expect((await plain(WEB)).status).toBe(201);
});

test("the session cookie: HttpOnly, SameSite=Lax, not Secure on localhost", async () => {
  const [cookie] = (await signIn(IRINA)).headers.getSetCookie();
  expect(cookie).toStartWith("better-auth.session_token=");
  expect(cookie).toContain("; Path=/");
  expect(cookie).toContain("; HttpOnly");
  expect(cookie).toContain("; SameSite=Lax");
  expect(cookie).not.toContain("Secure");
});
