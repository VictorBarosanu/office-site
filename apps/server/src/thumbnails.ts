// apps/server/src/thumbnails.ts — the job: strip the photo's metadata, make a thumbnail, drop the original
import { mkdir, rename, unlink } from "node:fs/promises";
import type { Job } from "bullmq";
import sharp from "sharp";
import { announce } from "./photo-news";
import { INCOMING, PHOTOS, thumbnailName } from "./photos";
import type { ThumbnailJob } from "./queue";

export const THUMBNAIL_SIZE = 320;
// 100 megapixels: more than any phone takes. A small file can claim a huge size (a PNG of
// 16000×16000 is under 1 MB), and decoding it would take gigabytes: refused from its header
const MAX_PIXELS = 100_000_000;

export async function processPhoto(name: string) {
  const incoming = new URL(name, INCOMING);
  const photo = new URL(name, PHOTOS);
  // a retry of a job that had finished (the worker stopped before it said so): done already
  if (
    !(await Bun.file(incoming).exists()) &&
    (await Bun.file(photo).exists())
  ) {
    return;
  }
  const original = await Bun.file(incoming).bytes();
  // autoOrient: turn the pixels the way the phone's EXIF says, before the EXIF goes.
  // sharp writes no metadata unless asked (keepMetadata): GPS, phone model, all gone
  const clean = await sharp(original, { limitInputPixels: MAX_PIXELS })
    .autoOrient()
    .toBuffer();
  // fit inside 320×320, never bigger than the photo itself
  const thumbnail = await sharp(clean)
    .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, {
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({ quality: 80 })
    .toBuffer();
  await mkdir(PHOTOS, { recursive: true });
  // the thumbnail first, the photo last: the photo's file is what says "ready"
  await Bun.write(new URL(thumbnailName(name), PHOTOS), thumbnail);
  // written under another name, then renamed (one step): never half a photo on the route
  const partial = new URL(`${name}.partial`, PHOTOS);
  await Bun.write(partial, clean);
  await rename(partial, photo);
  // the photo route serves photos/ only; the original, GPS and all, is no longer needed
  await unlink(incoming);
}

// what the worker runs per job; a throw fails this try, and BullMQ tries again
export async function thumbnailJob(job: Job<ThumbnailJob>) {
  try {
    await processPhoto(job.data.photo);
  } catch (error) {
    // the last try failed too: drop the file as sent (its GPS with it), and the photo
    // is "failed", not "processing" forever
    if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1)) {
      await unlink(new URL(job.data.photo, INCOMING)).catch(() => undefined);
      await announce(job.data.photo).catch(() => undefined);
    }
    throw error;
  }
  // ready: tell the API, whose waiting requests answer now (step 10.2). A failed publish
  // fails the job on purpose: BullMQ tries again, processPhoto returns at once, and announces
  await announce(job.data.photo);
}
