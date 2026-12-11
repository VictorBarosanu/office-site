// apps/server/src/worker.ts — bun run worker: a process of its own, beside the API, doing the queue's jobs
import { Worker } from "bullmq";
import { connection, THUMBNAILS, type ThumbnailJob } from "./queue";
import { thumbnailJob } from "./thumbnails";

const worker = new Worker<ThumbnailJob>(THUMBNAILS, thumbnailJob, {
  connection: connection(),
});
worker.on("completed", (job) => console.log(`done: ${job.data.photo}`));
worker.on("failed", (job, error) =>
  console.error(
    `failed (try ${job?.attemptsMade} of ${job?.opts.attempts}): ${job?.data.photo}: ${error.message}`
  )
);
console.log(`worker: waiting for ${THUMBNAILS} jobs`);

// Ctrl+C: finish the job in hand, then stop
process.on("SIGINT", async () => {
  await worker.close();
  process.exit(0);
});
