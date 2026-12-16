// apps/server/src/photo-news.ts — "the worker is done with this photo": from the worker's process to the API's, over Redis pub/sub
import { RedisClient } from "bun";
import { REDIS_URL, redis } from "./redis";

// the one channel; each message is a photo's file name
export const PHOTO_DONE = "photo-done";

// the worker's side. A publish reaches whoever is subscribed at that moment, and nobody later
export const announce = (name: string) => redis.publish(PHOTO_DONE, name);

// the API's side: what to call when a photo's news comes, for every request waiting for it
const waiting = new Map<string, Set<() => void>>();

// how many requests are waiting right now (the tests check it drops back)
export const waiters = () =>
  [...waiting.values()].reduce((sum, wakes) => sum + wakes.size, 0);

// the channels this process listens to, and what each does with a message: photo-done wakes
// the waiting requests; the chat's fan-out (step 7, fanout.ts) adds its own channel at import
const listeners = new Map<string, (message: string) => void>([
  [
    PHOTO_DONE,
    (name) => {
      for (const wake of waiting.get(name) ?? []) {
        wake();
      }
    },
  ],
]);
export const listen = (channel: string, onMessage: (message: string) => void) =>
  listeners.set(channel, onMessage);

// one subscriber connection for the whole process, all channels, opened when the API starts
// (index.tsx) or at the first wait or broadcast, never at import (the worker imports this file
// to announce): a subscribed connection can run nothing else, and one per waiting request
// would be a connection each. Its messages are handed out here, in memory. It keeps
// reconnecting while Redis is away; but
// a reconnected client does not always subscribe again (measured: Redis away 60 s, then no
// message reached it), so a subscriber that loses Redis is closed and a new one subscribes,
// which waits for Redis to come back
let subscriber: Promise<unknown> | undefined;
export function subscribed() {
  if (!subscriber) {
    const client = new RedisClient(REDIS_URL, { maxRetries: 1_000_000 });
    let connects = 0;
    const renew = () => {
      client.onclose = null;
      client.onconnect = null;
      client.close();
      subscriber = undefined;
      console.error("pub/sub: the subscriber lost Redis; subscribing again");
      setTimeout(() => subscribed().catch(() => undefined), 1000);
    };
    client.onconnect = () => {
      connects += 1;
      if (connects > 1) {
        renew(); // back after an outage: the subscriptions may not be
      }
    };
    client.onclose = renew;
    subscriber = Promise.all(
      [...listeners].map(([channel, onMessage]) =>
        client.subscribe(channel, onMessage)
      )
    ).catch((error) => {
      client.close(); // or it keeps reconnecting, one more client per failed try
      subscriber = undefined; // the next wait tries again
      throw error;
    });
  }
  return subscriber;
}

// true when the worker says it is done with this photo; false when the signal ends the wait
// first (a timeout, the client gone). Either way the wait is removed: nothing is left behind
export function waitForNews(name: string, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    const wakes = waiting.get(name) ?? new Set();
    const end = (news: boolean) => {
      wakes.delete(wake);
      if (wakes.size === 0) {
        waiting.delete(name);
      }
      signal.removeEventListener("abort", stop);
      resolve(news);
    };
    const wake = () => end(true);
    const stop = () => end(false);
    wakes.add(wake);
    waiting.set(name, wakes);
    if (signal.aborted) {
      stop();
    } else {
      signal.addEventListener("abort", stop, { once: true });
    }
  });
}
