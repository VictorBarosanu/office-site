// apps/server/src/redis.ts — the one Redis connection, opened once: Bun's own client, nothing to install
import { RedisClient } from "bun";

// REDIS_URL: .env for the app (compose's Redis, or Upstash); .env.test for bun test
const url = Bun.env.REDIS_URL;
if (!url) {
  throw new Error("Set REDIS_URL in apps/server/.env: copy .env.example");
}

// Redis down: a command throws at once (enableOfflineQueue: false) instead of waiting in a
// queue with the request; the client keeps reconnecting (Bun gives up after 20 tries
// otherwise) and works again as soon as Redis is back
export const redis = new RedisClient(url, {
  enableOfflineQueue: false,
  maxRetries: 1_000_000,
});
// connect now, not at the first command: without the queue, that command would throw
redis.connect().catch(() => undefined);
export const REDIS_URL = url;
