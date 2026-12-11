// apps/server/src/thumbnails.test.ts — the worker strips the photo's EXIF and makes a thumbnail, through a real queue
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdir, readdir, rmdir } from "node:fs/promises";
import { type Job, QueueEvents, Worker } from "bullmq";
import sharp from "sharp";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { getPhoto } from "./db/buildings";
import {
  deletePhoto,
  INCOMING,
  PHOTOS,
  photoStatus,
  storePhoto,
  thumbnailName,
} from "./photos";
import { connection, THUMBNAILS, type ThumbnailJob, thumbnails } from "./queue";
import {
  as,
  cookieOf,
  IRINA,
  PASSWORD,
  signIn,
  verifyEveryone,
} from "./testing";
import { processPhoto, THUMBNAIL_SIZE, thumbnailJob } from "./thumbnails";

const BUILDING = "4d76b72c-33e5-484c-8c44-3165dc270dca"; // a fixture
const stored: string[] = [];
let admin: ReturnType<typeof as>;
let worker: Worker<ThumbnailJob>;
let events: QueueEvents;

// a phone's photo: 640×480 as stored, with the phone's model and where it was taken in its
// EXIF, and orientation 6: the phone was held upright, so it is shown 480×640
const phonePhoto = () =>
  sharp({
    create: { background: "#d35400", channels: 3, height: 480, width: 640 },
  })
    .jpeg()
    .withExif({
      IFD0: { Make: "Lab", Model: "Lab Phone 9" },
      IFD3: {
        GPSLatitude: "44/1 26/1 0/1",
        GPSLatitudeRef: "N",
        GPSLongitude: "26/1 6/1 0/1",
        GPSLongitudeRef: "E",
      },
    })
    .withMetadata({ orientation: 6 })
    .toBuffer();

// a PNG whose header says 12000×12000 (144 megapixels: over our 100, under sharp's own 268):
// a real 1×1 PNG with the size in its header changed, and the header's checksum redone
const hugePng = async () => {
  const png = await sharp({
    create: { background: "#000", channels: 3, height: 1, width: 1 },
  })
    .png()
    .toBuffer();
  const header = new DataView(png.buffer, png.byteOffset);
  header.setUint32(16, 12_000); // width
  header.setUint32(20, 12_000); // height
  header.setUint32(29, Bun.hash.crc32(png.subarray(12, 29)));
  return png;
};

// the admin's upload, as the page sends it
const upload = async (bytes: Uint8Array, name: string) => {
  const form = new FormData();
  form.append("photo", new File([bytes], name));
  const res = await admin(`/api/buildings/${BUILDING}/photo`, {
    body: form,
    headers: { Origin: "http://localhost:5173" },
    method: "POST",
  });
  expect(res.status).toBe(201);
  const { photo } = (await res.json()) as { photo: string };
  stored.push(photo);
  const [job] = (await thumbnails.getJobs()).filter(
    (j) => j.data.photo === photo
  );
  return { job: job as Job<ThumbnailJob>, photo };
};

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
  admin = as(cookieOf(await signIn(IRINA)));
  // jobs other test files left waiting: their files are gone
  await thumbnails.drain(true);
  worker = new Worker<ThumbnailJob>(THUMBNAILS, thumbnailJob, {
    connection: connection(),
  });
  events = new QueueEvents(THUMBNAILS, { connection: connection() });
  await events.waitUntilReady();
});

afterAll(async () => {
  await worker.close();
  await events.close();
  await Promise.all(stored.map(deletePhoto));
});

test("the job turns the photo upright, drops the EXIF, makes a WebP thumbnail and deletes the original", async () => {
  const bytes = await phonePhoto();
  expect(await sharp(bytes).metadata()).toMatchObject({
    height: 480,
    orientation: 6,
    width: 640,
  });
  const name = await storePhoto(bytes, "jpg");
  stored.push(name);
  await processPhoto(name);
  const photo = await sharp(
    await Bun.file(new URL(name, PHOTOS)).bytes()
  ).metadata();
  // upright: the pixels turned, since the orientation tag is gone with the rest
  expect(photo).toMatchObject({ format: "jpeg", height: 640, width: 480 });
  expect(photo.exif).toBeUndefined();
  const thumb = await sharp(
    await Bun.file(new URL(thumbnailName(name), PHOTOS)).bytes()
  ).metadata();
  expect(thumb).toMatchObject({ format: "webp", height: THUMBNAIL_SIZE });
  expect(thumb.exif).toBeUndefined();
  expect(await readdir(INCOMING)).not.toContain(name);
  // a retry of the same job (the worker stopped before it said "done"): nothing to do
  await processPhoto(name);
  expect(await photoStatus(name)).toBe("ready");
});

test("the photo is ready only once its thumbnail is there", async () => {
  const name = await storePhoto(await phonePhoto(), "jpg");
  stored.push(name);
  // a folder where the thumbnail goes: writing the thumbnail fails
  const thumbnail = new URL(thumbnailName(name), PHOTOS);
  await mkdir(thumbnail, { recursive: true });
  await expect(processPhoto(name)).rejects.toThrow();
  await rmdir(thumbnail);
  expect(await photoStatus(name)).toBe("processing");
});

test("a photo over 100 megapixels is refused from its header, never decoded", async () => {
  const name = await storePhoto(await hugePng(), "png");
  stored.push(name);
  await expect(processPhoto(name)).rejects.toThrow("pixel limit");
});

test("an upload goes through the queue to a worker, then the photo is served, stripped", async () => {
  const { job, photo } = await upload(await phonePhoto(), "IMG_0001.jpg");
  await job.waitUntilFinished(events, 30_000);
  expect(await getPhoto(BUILDING)).toBe(photo);
  const served = await admin(`/api/buildings/${BUILDING}/photo`);
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/jpeg");
  const metadata = await sharp(await served.bytes()).metadata();
  expect(metadata.exif).toBeUndefined();
  const thumb = await admin(`/api/buildings/${BUILDING}/photo?size=thumbnail`);
  expect(thumb.headers.get("content-type")).toBe("image/webp");
  expect(
    await (await admin(`/api/buildings/${BUILDING}`)).json()
  ).toMatchObject({
    photoStatus: "ready",
  });
}, 40_000);

test("a photo the worker cannot read is tried 3 times, then dropped: failed, not processing", async () => {
  // a JPEG's first bytes, then nothing a decoder can read: the upload's check takes it
  const junk = new Uint8Array(2000);
  junk.set([0xff, 0xd8, 0xff, 0xe0]);
  const { job, photo } = await upload(junk, "junk.jpg");
  await expect(job.waitUntilFinished(events, 30_000)).rejects.toThrow(
    "corrupt header"
  );
  expect(await thumbnails.getJobState(job.id ?? "")).toBe("failed");
  expect((await thumbnails.getJob(job.id ?? ""))?.attemptsMade).toBe(3);
  // the file as sent is gone, so the page stops asking
  expect(await readdir(INCOMING)).not.toContain(photo);
  const building = await (await admin(`/api/buildings/${BUILDING}`)).json();
  expect(building).toMatchObject({ photoStatus: "failed" });
  const served = await admin(`/api/buildings/${BUILDING}/photo`);
  expect(served.status).toBe(404);
  expect(await served.json()).toMatchObject({ photoStatus: "failed" });
}, 40_000);

test("Redis unreachable: the upload answers 503 in about 2 s, and the photo is failed, not processing", async () => {
  // what BullMQ's client does while Redis is down: the add waits, and never settles
  const add = spyOn(thumbnails, "add").mockImplementation(
    () => new Promise<never>(() => undefined)
  );
  const form = new FormData();
  form.append("photo", new File([await phonePhoto()], "IMG_0002.jpg"));
  const started = performance.now();
  const res = await admin(`/api/buildings/${BUILDING}/photo`, {
    body: form,
    headers: { Origin: "http://localhost:5173" },
    method: "POST",
  });
  const took = performance.now() - started;
  add.mockRestore();
  expect(res.status).toBe(503);
  expect(res.headers.get("content-type")).toBe("application/problem+json");
  expect(took).toBeLessThan(3000);
  const photo = (await getPhoto(BUILDING)) ?? "";
  stored.push(photo);
  expect(await photoStatus(photo)).toBe("failed");
  expect(await readdir(INCOMING)).not.toContain(photo);
});
