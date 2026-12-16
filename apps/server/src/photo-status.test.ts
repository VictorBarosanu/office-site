// apps/server/src/photo-status.test.ts — how the page learns that the photo is ready: the status route
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Job } from "bullmq";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { setPhoto } from "./db/buildings";
import { PHOTO_DONE, subscribed, waiters } from "./photo-news";
import { deletePhoto, storePhoto } from "./photos";
import type { ThumbnailJob } from "./queue";
import { redis } from "./redis";
import {
  ANDREI,
  as,
  cookieOf,
  PASSWORD,
  signIn,
  verifyEveryone,
} from "./testing";
import { processPhoto, thumbnailJob } from "./thumbnails";

const BUILDING = "36a5962b-ea1c-46ab-abc3-7e564a2995f8"; // a fixture
// an 8×8 red JPEG, 269 bytes
const JPEG = Uint8Array.fromBase64(
  "/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCeACoH/9k="
);
const stored: string[] = [];
let andrei: ReturnType<typeof as>;
const LONG_POLL_MS = Number(Bun.env.LONG_POLL_MS);

// what the worker does with a job (bun run worker): the photo processed, then the news on
// Redis. attemptsMade 2 is its last try of 3: a failure then is final, and announced too
const work = (name: string, attemptsMade = 0) =>
  thumbnailJob({
    attemptsMade,
    data: { photo: name },
    opts: { attempts: 3 },
  } as Job<ThumbnailJob>);

// subscribers to photo-done on the whole Redis server: a `bun run dev` beside the tests has
// its own. Counted before this file's first wait
const subscribers = async () =>
  ((await redis.send("PUBSUB", ["NUMSUB", PHOTO_DONE])) as [string, number])[1];
let subscribersBefore: number;

// until n requests wait for news (each subscribes, then waits)
async function waitersReach(n: number, tries = 100) {
  if (waiters() !== n && tries > 0) {
    await Bun.sleep(10);
    return waitersReach(n, tries - 1);
  }
  expect(waiters()).toBe(n);
}

// a photo as the upload leaves it: in incoming/, waiting for the worker ("processing")
async function processing() {
  const name = await storePhoto(JPEG, "jpg");
  stored.push(name);
  await setPhoto(BUILDING, name);
  return name;
}

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
  andrei = as(cookieOf(await signIn(ANDREI)));
  subscribersBefore = await subscribers();
});

afterAll(async () => {
  await Promise.all(stored.map(deletePhoto));
});

test("the status route answers the photo's status alone: processing, then ready", async () => {
  const name = await processing();
  const before = await andrei(`/api/buildings/${BUILDING}/photo/status`);
  expect(before.status).toBe(200);
  expect(await before.json()).toEqual({ photoStatus: "processing" });
  await processPhoto(name);
  const after = await andrei(`/api/buildings/${BUILDING}/photo/status`);
  expect(await after.json()).toEqual({ photoStatus: "ready" });
});

test("the status route: 404 for a building that does not exist, 401 signed out", async () => {
  const missing = await andrei(
    "/api/buildings/00000000-0000-4000-8000-000000000000/photo/status"
  );
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ detail: "No such building" });
  const signedOut = await as("")(`/api/buildings/${BUILDING}/photo/status`);
  expect(signedOut.status).toBe(401);
});

test("long polling: ?wait=1 waits for the worker, and answers as soon as it says ready", async () => {
  const name = await processing();
  const started = performance.now();
  const answer = andrei(`/api/buildings/${BUILDING}/photo/status?wait=1`);
  await waitersReach(1);
  await work(name);
  const res = await answer;
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ photoStatus: "ready" });
  expect(performance.now() - started).toBeLessThan(LONG_POLL_MS);
  await waitersReach(0);
});

test("long polling: no news before LONG_POLL_MS is a 204, and the wait is gone", async () => {
  await processing();
  // only ?wait=1 waits
  const now = await andrei(`/api/buildings/${BUILDING}/photo/status?wait=0`);
  expect(await now.json()).toEqual({ photoStatus: "processing" });
  const started = performance.now();
  const res = await andrei(`/api/buildings/${BUILDING}/photo/status?wait=1`);
  expect(res.status).toBe(204);
  expect(performance.now() - started).toBeGreaterThanOrEqual(LONG_POLL_MS - 50);
  expect(waiters()).toBe(0);
});

test("long polling: a client that goes away frees its wait at once", async () => {
  await processing();
  const leave = new AbortController();
  const answer = andrei(`/api/buildings/${BUILDING}/photo/status?wait=1`, {
    signal: leave.signal,
  });
  await waitersReach(1);
  leave.abort();
  // at once: long before LONG_POLL_MS would have ended it
  await Bun.sleep(50);
  expect(waiters()).toBe(0);
  expect((await answer).status).toBe(204);
});

test("long polling: a photo replaced while waiting answers for the building's new photo, never the old one's failure", async () => {
  const first = await processing();
  const answer = andrei(`/api/buildings/${BUILDING}/photo/status?wait=1`);
  await waitersReach(1);
  // another upload, as the route does it: the new photo in, the old one deleted
  const second = await processing();
  await deletePhoto(first);
  // the worker's last try on the first photo finds nothing: "failed", and announced
  await expect(work(first, 2)).rejects.toThrow();
  const res = await answer;
  expect(res.status).toBe(204); // the building's photo is still processing: ask again
  const again = andrei(`/api/buildings/${BUILDING}/photo/status?wait=1`);
  await waitersReach(1);
  await work(second);
  expect(await (await again).json()).toEqual({ photoStatus: "ready" });
  await waitersReach(0);
});

test("long polling: a photo that is not processing answers at once, and one connection subscribes for every wait", async () => {
  const name = await processing();
  await processPhoto(name);
  const started = performance.now();
  const res = await andrei(`/api/buildings/${BUILDING}/photo/status?wait=1`);
  expect(await res.json()).toEqual({ photoStatus: "ready" });
  expect(performance.now() - started).toBeLessThan(500);
  expect(waiters()).toBe(0);
  // every wait in this file shared one subscriber connection: one more than before them
  await subscribed();
  expect(await subscribers()).toBe(subscribersBefore + 1);
});
