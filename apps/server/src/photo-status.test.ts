// apps/server/src/photo-status.test.ts — how the page learns that the photo is ready: the status route
import { afterAll, beforeAll, expect, test } from "bun:test";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { setPhoto } from "./db/buildings";
import { deletePhoto, storePhoto } from "./photos";
import {
  ANDREI,
  as,
  cookieOf,
  PASSWORD,
  signIn,
  verifyEveryone,
} from "./testing";
import { processPhoto } from "./thumbnails";

const BUILDING = "36a5962b-ea1c-46ab-abc3-7e564a2995f8"; // a fixture
// an 8×8 red JPEG, 269 bytes
const JPEG = Uint8Array.fromBase64(
  "/9j/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCeACoH/9k="
);
const stored: string[] = [];
let andrei: ReturnType<typeof as>;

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
