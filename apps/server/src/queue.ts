// apps/server/src/queue.ts — the thumbnails queue: the API adds a job, the worker (src/worker.ts) does it
import { createBunRedisClient, Queue } from "bullmq";
import { RedisClient } from "bun";
import { REDIS_URL } from "./redis";

export const THUMBNAILS = "thumbnails";
export interface ThumbnailJob {
  photo: string; // the file's name in uploads/incoming/
}

// BullMQ on Bun's own Redis client (the one step 3 uses): nothing more to install.
// A connection of its own: the worker blocks on its connection while it waits for jobs
export const connection = () =>
  createBunRedisClient(new RedisClient(REDIS_URL));

export const thumbnails = new Queue<ThumbnailJob>(THUMBNAILS, {
  connection: connection(),
  defaultJobOptions: {
    // 3 tries, 1 s then 2 s apart: a busy disk or a restart is often gone by then
    attempts: 3,
    backoff: { delay: 1000, type: "exponential" },
    // keep the last 100 done and 1000 failed jobs to look at, not every one forever
    removeOnComplete: 100,
    removeOnFail: 1000,
  },
});
