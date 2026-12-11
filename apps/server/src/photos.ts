// apps/server/src/photos.ts — a building's photo: checked by its bytes, stored on disk under a new name
import { mkdir, unlink } from "node:fs/promises";

// outside public/: serveStatic never hands these out
export const UPLOADS = new URL("../uploads/", import.meta.url);
// the file as it was sent, GPS and phone model and all: no route ever reads this folder
export const INCOMING = new URL("incoming/", UPLOADS);
// what the photo route serves: the worker writes it, metadata stripped (step 6)
export const PHOTOS = new URL("photos/", UPLOADS);

// 5 MiB: a phone photo fits; above it, a 413
export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;

// what a file is, by its first bytes ("magic bytes"): never by its name or the type the
// browser sent, which the sender chooses
const KINDS = [
  { ext: "jpg", magic: [0xff, 0xd8, 0xff], type: "image/jpeg" },
  {
    ext: "png",
    magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    type: "image/png",
  },
  // RIFF, 4 bytes of size, then WEBP
  { ext: "webp", magic: [0x52, 0x49, 0x46, 0x46], type: "image/webp" },
] as const;

const startsWith = (bytes: Uint8Array, magic: readonly number[], at = 0) =>
  magic.every((byte, i) => bytes[at + i] === byte);

export function sniff(bytes: Uint8Array) {
  return KINDS.find(
    (kind) =>
      startsWith(bytes, kind.magic) &&
      (kind.ext !== "webp" || startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8))
  );
}

export const typeOf = (name: string) =>
  KINDS.find((kind) => name.endsWith(`.${kind.ext}`))?.type ??
  "application/octet-stream";

// into incoming/, under a new random name with the extension of what the bytes are:
// nothing of the sender's name is kept
export async function storePhoto(bytes: Uint8Array, ext: string) {
  await mkdir(INCOMING, { recursive: true });
  const name = `${crypto.randomUUID()}.${ext}`;
  await Bun.write(new URL(name, INCOMING), bytes);
  return name;
}

// the photo the routes may serve: only ever the processed one, in photos/
export const photoFile = (name: string) => Bun.file(new URL(name, PHOTOS));

// the worker's small copy beside it: <uuid>.thumb.webp
const EXTENSION = /\.\w+$/;
export const thumbnailName = (name: string) =>
  name.replace(EXTENSION, ".thumb.webp");

// none: no photo; processing: uploaded, not processed yet; ready: served; failed: the
// worker gave up and deleted the file as sent (thumbnails.ts)
export async function photoStatus(name: string | null) {
  if (!name) {
    return "none";
  }
  if (await photoFile(name).exists()) {
    return "ready";
  }
  return (await Bun.file(new URL(name, INCOMING)).exists())
    ? "processing"
    : "failed";
}

export async function deletePhoto(name: string) {
  const gone = () => undefined;
  await unlink(new URL(name, INCOMING)).catch(gone);
  await unlink(new URL(name, PHOTOS)).catch(gone);
  await unlink(new URL(thumbnailName(name), PHOTOS)).catch(gone);
}
