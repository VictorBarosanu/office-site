// apps/server/src/photos.test.ts — the building photo: checked by its bytes and its size, stored under a new name
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { getPhoto } from "./db/buildings";
import { deletePhoto, INCOMING, MAX_PHOTO_BYTES } from "./photos";
import {
  ANDREI,
  as,
  cookieOf,
  IRINA,
  PASSWORD,
  signIn,
  verifyEveryone,
} from "./testing";

const BUILDING = "4d76b72c-33e5-484c-8c44-3165dc270dca"; // a fixture
// an 8×8 red JPEG, 269 bytes
const JPEG = Uint8Array.fromBase64(
  "/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCeACoH/9k="
);
// a new UUID, and the extension of what the bytes are
const STORED_NAME = /^[0-9a-f-]{36}\.jpg$/;
const stored: string[] = [];
let admin: ReturnType<typeof as>;
let andrei: ReturnType<typeof as>;

// a browser's form post: multipart/form-data, the file in the field "photo"
const upload = (who: typeof admin, bytes: Uint8Array, name: string) => {
  const form = new FormData();
  form.append("photo", new File([bytes], name, { type: "image/jpeg" }));
  return who(`/api/buildings/${BUILDING}/photo`, {
    body: form,
    headers: { Origin: "http://localhost:5173" },
    method: "POST",
  });
};

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
  admin = as(cookieOf(await signIn(IRINA)));
  andrei = as(cookieOf(await signIn(ANDREI)));
});

afterAll(async () => {
  await Promise.all(stored.map(deletePhoto));
});

test("a JPEG is stored under a new name in incoming/, and never served as it was sent", async () => {
  const res = await upload(admin, JPEG, "my holiday.png");
  expect(res.status).toBe(201);
  const { photo } = (await res.json()) as { photo: string };
  stored.push(photo);
  // a UUID and the extension of what the bytes are, never the sender's name
  expect(photo).toMatch(STORED_NAME);
  expect(await readdir(INCOMING)).toContain(photo);
  expect(await getPhoto(BUILDING)).toBe(photo);
  // right after the 201: a 404 that says why, never the original (GPS and all)
  const served = await andrei(`/api/buildings/${BUILDING}/photo`);
  expect(served.status).toBe(404);
  expect(served.headers.get("content-type")).toBe("application/problem+json");
  expect(await served.json()).toMatchObject({
    detail: "The photo is still processing",
    photoStatus: "processing",
  });
  const building = await (await andrei(`/api/buildings/${BUILDING}`)).json();
  expect(building).toMatchObject({ id: BUILDING, photoStatus: "processing" });
});

test("a text file named .jpg is a 415: the bytes decide, not the name", async () => {
  const text = new TextEncoder().encode("<script>alert(1)</script>");
  const res = await upload(admin, text, "photo.jpg");
  expect(res.status).toBe(415);
  expect(await res.json()).toMatchObject({ title: "Unsupported Media Type" });
});

test("a file of exactly 5 MiB is accepted: the limit is the file's, not the form's", async () => {
  const five = new Uint8Array(MAX_PHOTO_BYTES);
  five.set(JPEG);
  const res = await upload(admin, five, "five.jpg");
  expect(res.status).toBe(201);
  stored.push(((await res.json()) as { photo: string }).photo);
});

test("a file over 5 MiB is a 413", async () => {
  const big = new Uint8Array(MAX_PHOTO_BYTES + 1);
  big.set(JPEG.subarray(0, 3));
  const res = await upload(admin, big, "big.jpg");
  expect(res.status).toBe(413);
});

test("a field worker's upload is a 403", async () => {
  expect((await upload(andrei, JPEG, "photo.jpg")).status).toBe(403);
});
