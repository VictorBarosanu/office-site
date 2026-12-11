// apps/server/src/rate-limit.test.ts — the search's limit, both counters, and Better Auth's limit on sign-in
import { beforeAll, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { db } from "./db";
import { session } from "./db/schema";
import type { SignedIn } from "./guards";
import { memoryCounter, rateLimit, redisCounter } from "./rate-limit";
import { redis } from "./redis";
import {
  ANDREI,
  anAddress,
  as,
  cookieOf,
  PASSWORD,
  postJson,
  request,
  signIn,
  verifyEveryone,
} from "./testing";

const ANDREI_ID = "26bc4094-d586-4223-9561-ef242d835677"; // a fixture
let andrei: ReturnType<typeof as>;

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
  andrei = as(cookieOf(await signIn(ANDREI)));
  // a new window: whatever an earlier run counted is gone
  await redis.del(`limit:search:${ANDREI_ID}`);
});

test("the 61st search in a minute is a 429, with Retry-After", async () => {
  // 60 at once: INCR is atomic, so each one gets its own count, none is lost
  const sixty = await Promise.all(
    Array.from({ length: 60 }, () => andrei("/api/buildings/search?q=bloc"))
  );
  expect(sixty.map((r) => r.status)).toEqual(new Array(60).fill(200));
  const res = await andrei("/api/buildings/search?q=bloc");
  expect(res.status).toBe(429);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  const retryAfter = Number(res.headers.get("retry-after"));
  expect(retryAfter).toBeGreaterThan(0);
  expect(retryAfter).toBeLessThanOrEqual(60);
  expect(await res.json()).toMatchObject({
    status: 429,
    title: "Too Many Requests",
  });
  // the count is in Redis, where every server process reads it
  expect(Number(await redis.get(`limit:search:${ANDREI_ID}`))).toBe(61);
});

for (const [name, counter] of [
  ["memory", memoryCounter()],
  ["Redis", redisCounter(redis)],
] as const) {
  test(`the ${name} counter counts, then starts over when the window ends`, async () => {
    const key = `limit:test:${crypto.randomUUID()}`;
    expect((await counter.hit(key, 1)).hits).toBe(1);
    const second = await counter.hit(key, 1);
    expect(second).toEqual({ hits: 2, resetIn: 1 });
    await Bun.sleep(1100);
    expect((await counter.hit(key, 1)).hits).toBe(1);
  });
}

test("Retry-After is never below 1 s, even when the window ends mid-count", async () => {
  // a counter whose key expired between INCR and TTL: Redis answers TTL -2
  const ended = { hit: () => Promise.resolve({ hits: 61, resetIn: -2 }) };
  const app = new Hono<SignedIn>()
    .use((c, next) => {
      c.set("user", { id: "someone" } as SignedIn["Variables"]["user"]);
      return next();
    })
    .get("/", rateLimit("test", { counter: ended, max: 60, window: 60 }), (c) =>
      c.text("ok")
    );
  const res = await app.request("/");
  expect(res.headers.get("retry-after")).toBe("1");
  // and the text says the same seconds
  expect(await res.json()).toMatchObject({
    detail: "Too many requests: try again in 1 s",
  });
});

test("Better Auth allows 5 sign-ins a minute from one address, counted in Redis", async () => {
  const address = anAddress();
  const five = await Promise.all(
    Array.from({ length: 5 }, () => signIn(ANDREI, "a-wrong-password", address))
  );
  expect(five.map((r) => r.status)).toEqual(new Array(5).fill(401));
  // the right password too: the address has had its 5
  const sixth = await signIn(ANDREI, PASSWORD, address);
  expect(sixth.status).toBe(429);
  expect(sixth.headers.getSetCookie()).toEqual([]);
  expect(await redis.get(`${address}|/sign-in/email`)).toBe("6");
  // another client, from another address, is not held back
  expect((await signIn(ANDREI)).status).toBe(200);
});

test("a made-up X-Forwarded-For does not dodge it: the address is the socket's", async () => {
  const socket = anAddress();
  // 12 wrong passwords from one connection, each claiming another address
  const tries = await Promise.all(
    Array.from({ length: 12 }, () => {
      const wrong = postJson({ email: ANDREI, password: "a-wrong-password" });
      wrong.headers = { ...wrong.headers, "X-Forwarded-For": anAddress() };
      return request("/api/auth/sign-in/email", wrong, socket);
    })
  );
  const statuses = tries.map((r) => r.status).sort();
  expect(statuses).toEqual([
    ...new Array(5).fill(401),
    ...new Array(7).fill(429),
  ]);
});

test("sessions are still rows in Postgres, as in week 8", async () => {
  const rows = await db
    .select()
    .from(session)
    .where(eq(session.userId, ANDREI_ID));
  expect(rows.length).toBeGreaterThan(0);
});

test("Redis losing its copy of a session signs nobody out", async () => {
  const cookie = cookieOf(await signIn(ANDREI));
  // the session token: the cookie's value up to the dot (the rest is its signature)
  const [, value = ""] = cookie.split("=");
  const [token = ""] = decodeURIComponent(value).split(".");
  expect(await redis.exists(token)).toBe(true);
  await redis.del(token);
  // Better Auth reads Redis first, finds nothing, then finds the row in Postgres
  expect((await as(cookie)("/api/buildings")).status).toBe(200);
});

test("Redis failing on a read signs nobody out either: Postgres answers", async () => {
  const cookie = cookieOf(await signIn(ANDREI));
  // what Redis down looks like to the app: the read throws at once
  const down = spyOn(redis, "get").mockRejectedValue(
    new Error("Connection closed")
  );
  const res = await as(cookie)("/api/buildings");
  down.mockRestore();
  expect(res.status).toBe(200);
});
