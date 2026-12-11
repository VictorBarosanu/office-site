// apps/server/src/rate-limit.ts — at most max requests per window per user, then 429
import type { RedisClient } from "bun";
import { createMiddleware } from "hono/factory";
import type { SignedIn } from "./guards";
import { problem } from "./problem";

// a count per key that starts over every window: the hits so far, and the seconds left
export interface Counter {
  hit: (
    key: string,
    window: number
  ) => Promise<{ hits: number; resetIn: number }>;
}

// in this process's memory: the fastest, but each server process counts alone,
// and a restart forgets every count
export function memoryCounter(): Counter {
  const windows = new Map<string, { endsAt: number; hits: number }>();
  return {
    hit(key, window) {
      const now = Date.now();
      let current = windows.get(key);
      if (!current || current.endsAt <= now) {
        current = { endsAt: now + window * 1000, hits: 0 };
        windows.set(key, current);
      }
      current.hits += 1;
      const resetIn = Math.ceil((current.endsAt - now) / 1000);
      return Promise.resolve({ hits: current.hits, resetIn });
    },
  };
}

// in Redis: every process, and every restart, shares one count. INCR adds one and answers
// the new count; EXPIRE … NX starts the window's clock at the first hit only; TTL is what
// is left. Bun sends the three together, one round trip
export function redisCounter(redis: RedisClient): Counter {
  return {
    async hit(key, window) {
      const [hits, , resetIn] = await Promise.all([
        redis.incr(key),
        redis.send("EXPIRE", [key, String(window), "NX"]),
        redis.ttl(key),
      ]);
      return { hits, resetIn };
    },
  };
}

// after requireUser: the count is per signed-in user
export const rateLimit = (
  name: string,
  { counter, max, window }: { counter: Counter; max: number; window: number }
) =>
  createMiddleware<SignedIn>(async (c, next) => {
    const key = `limit:${name}:${c.get("user").id}`;
    const { hits, resetIn } = await counter.hit(key, window);
    if (hits > max) {
      // at least 1: a key that ends between INCR and TTL answers TTL -2
      const retryAfter = Math.max(resetIn, 1);
      c.header("Retry-After", String(retryAfter));
      return problem(c, 429, `Too many requests: try again in ${retryAfter} s`);
    }
    await next();
  });
