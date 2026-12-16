// apps/server/src/buildings.ts — the buildings API; the SQL lives in src/db/

import { getBunServer } from "@hono/bun";
import { fieldErrors, NewBuilding, PageQuery } from "@office/shared";
import type { Server } from "bun";
import { Building } from "field-app-contract/contract";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { describeRoute } from "hono-openapi";
import {
  createBuilding,
  deleteBuilding,
  getBuilding,
  getPhoto,
  listBuildings,
  searchBuildings,
  setPhoto,
  toMatchQuery,
} from "./db/buildings";
import { isForeignKeyError } from "./db/errors";
import { requireRole, requireUser, type SignedIn } from "./guards";
import {
  json,
  jsonBody,
  pageJson,
  pageParameters,
  problemJson,
} from "./openapi";
import { subscribed, waitForNews } from "./photo-news";
import {
  deletePhoto,
  MAX_PHOTO_BYTES,
  photoFile,
  photoStatus,
  sniff,
  storePhoto,
  thumbnailName,
  typeOf,
} from "./photos";
import { problem } from "./problem";
import { thumbnails } from "./queue";
import { rateLimit, redisCounter } from "./rate-limit";
import { redis } from "./redis";

// how long an upload waits for the queue (Redis) before it answers 503
const QUEUE_WAIT_MS = 2000;

// how long a waiting status request (?wait=1) holds on: under the 30 s a proxy or a browser
// may give up after. The tests' .env.test makes it 1 s; unset or empty is 25 s
const LONG_POLL_MS = Number(Bun.env.LONG_POLL_MS || 25_000);

// a stream says nothing while the photo processes: a comment line this often keeps it from
// looking dead to a proxy on the way (and to Bun, which closes a quiet connection after 10 s).
// It is also when the stream looks at the status again, should the worker's news be lost.
// The tests' .env.test makes it 0.5 s
const HEARTBEAT_MS = Number(Bun.env.HEARTBEAT_MS || 15_000);
// how long a new stream waits for the Redis subscription before it sends the status anyway
const SUBSCRIBE_WAIT_MS = 2000;

export const buildingsApi = new Hono<SignedIn>();

// every route below: signed-in users only (401 otherwise)
buildingsApi.use(requireUser);

// GET /api/buildings?limit=10&offset=0: one page, and the total
buildingsApi.get(
  "/",
  describeRoute({
    parameters: pageParameters,
    responses: {
      200: pageJson("One page of buildings, by label", Building),
      400: problemJson("A bad limit or offset"),
    },
    summary: "List the buildings",
    tags: ["buildings"],
  }),
  async (c) => {
    const page = PageQuery.safeParse(c.req.query());
    if (!page.success) {
      return problem(c, 400, "limit is 1 to 100, offset 0 or more", {
        errors: fieldErrors(page.error),
      });
    }
    return c.json(await listBuildings(page.data));
  }
);

// GET /api/buildings/search?q=lipscani: the best matches first, a page at a time
// a full-text query per keystroke: at most 60 a minute per user, counted in Redis
buildingsApi.get(
  "/search",
  rateLimit("search", { counter: redisCounter(redis), max: 60, window: 60 }),
  describeRoute({
    parameters: [
      { in: "query", name: "q", required: true, schema: { type: "string" } },
      ...(pageParameters ?? []),
    ],
    responses: {
      200: pageJson("One page of matches, the best first", Building),
      400: problemJson("No q, or a bad limit or offset"),
      429: problemJson("More than 60 searches in a minute: see Retry-After"),
    },
    summary: "Search the buildings' labels and comments",
    tags: ["buildings"],
  }),
  async (c) => {
    const page = PageQuery.safeParse(c.req.query());
    if (!page.success) {
      return problem(c, 400, "limit is 1 to 100, offset 0 or more", {
        errors: fieldErrors(page.error),
      });
    }
    const q = c.req.query("q")?.trim();
    if (!q) {
      return problem(c, 400, "q is required: the words to search for", {
        errors: { q: ["Type a word to search for"] },
      });
    }
    // "!!!" has no word in it: nothing can match
    const match = toMatchQuery(q);
    return c.json(
      match
        ? await searchBuildings(match, page.data)
        : { items: [], ...page.data, total: 0 }
    );
  }
);

// GET /api/buildings/<id>: one building, and its photo's status: none, processing or ready
buildingsApi.get(
  "/:id",
  describeRoute({
    responses: {
      200: json("The building", Building),
      404: problemJson("No such building"),
    },
    summary: "One building",
    tags: ["buildings"],
  }),
  async (c) => {
    const found = await getBuilding(c.req.param("id"));
    if (!found) {
      return problem(c, 404, "No such building");
    }
    return c.json({
      ...found.building,
      photoStatus: await photoStatus(found.photo),
    });
  }
);

// POST /api/buildings/<id>/photo, multipart/form-data with a "photo" file: an admin's write
buildingsApi.post(
  "/:id/photo",
  requireRole("admin"),
  // far too big: 413 from the Content-Length, before a byte of the body is read. The body is
  // the file plus the form around it (boundary, part headers): 64 KiB of room for that, and
  // the file's own size is checked below
  bodyLimit({
    maxSize: MAX_PHOTO_BYTES + 64 * 1024,
    onError: (c) => problem(c, 413, "The photo is over 5 MiB"),
  }),
  describeRoute({
    responses: {
      201: { description: "Stored under a new name, to be processed" },
      404: problemJson("No such building"),
      413: problemJson("Over 5 MiB"),
      415: problemJson("Not a JPEG, PNG or WebP"),
      503: problemJson("Processing is unavailable (Redis is down)"),
    },
    summary: "Upload the building's photo",
    tags: ["buildings"],
  }),
  async (c) => {
    const id = c.req.param("id");
    const old = await getPhoto(id);
    if (old === undefined) {
      return problem(c, 404, "No such building");
    }
    const form = await c.req.formData().catch(() => null);
    const file = form?.get("photo");
    if (!(file instanceof File)) {
      return problem(
        c,
        400,
        "Send the photo as multipart/form-data, field photo",
        {
          errors: { photo: ["Choose a photo"] },
        }
      );
    }
    if (file.size > MAX_PHOTO_BYTES) {
      return problem(c, 413, "The photo is over 5 MiB");
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    // the bytes decide, not file.type: Bun types a File by its name's extension
    const kind = sniff(bytes);
    if (!kind) {
      return problem(c, 415, "The photo must be a JPEG, PNG or WebP");
    }
    const name = await storePhoto(bytes, kind.ext);
    await setPhoto(id, name);
    if (old) {
      await deletePhoto(old);
    }
    // the worker strips it and makes the thumbnail; the answer does not wait for that.
    // Redis down: BullMQ's client waits for it to come back, so the upload waits 2 s at most,
    // then drops the file (the photo reads "failed", never "processing" for ever) and says so
    const queued = await Promise.race([
      thumbnails.add("photo", { photo: name }).then(
        () => true,
        () => false
      ),
      Bun.sleep(QUEUE_WAIT_MS).then(() => false),
    ]);
    if (!queued) {
      await deletePhoto(name);
      return problem(
        c,
        503,
        "Photo processing is unavailable right now: upload the photo again in a minute"
      );
    }
    return c.json({ photo: name }, 201);
  }
);

// GET /api/buildings/<id>/photo/status: only the photo's status, a few bytes, for the page to ask often.
// ?wait=1 is long polling: while the photo is processing, the answer waits for the worker's
// news (Redis pub/sub, photo-news.ts), or a 204 after LONG_POLL_MS: no news, ask again
buildingsApi.get(
  "/:id/photo/status",
  describeRoute({
    parameters: [{ in: "query", name: "wait", schema: { type: "string" } }],
    responses: {
      200: {
        description: "{ photoStatus }: none, processing, ready or failed",
      },
      204: { description: "?wait=1 and still processing: ask again" },
      404: problemJson("No such building"),
    },
    summary: "The building's photo status",
    tags: ["buildings"],
  }),
  async (c) => {
    const id = c.req.param("id");
    const name = await getPhoto(id);
    if (name === undefined) {
      return problem(c, 404, "No such building");
    }
    const status = await photoStatus(name);
    if (!name || status !== "processing" || c.req.query("wait") !== "1") {
      return c.json({ photoStatus: status });
    }
    // Bun closes a connection that sends nothing for 10 s; this one stays quiet longer
    getBunServer<Server<undefined>>(c)?.timeout(
      c.req.raw,
      LONG_POLL_MS / 1000 + 5
    );
    // the wait ends with the news, after LONG_POLL_MS, when the client goes away, or below
    const done = new AbortController();
    const news = waitForNews(
      name,
      AbortSignal.any([
        c.req.raw.signal,
        AbortSignal.timeout(LONG_POLL_MS),
        done.signal,
      ])
    );
    try {
      await Promise.race([subscribed(), news]);
      // the worker may have finished between the first look and the subscribe, and its
      // news is gone: look again, now that no news can be missed
      if ((await photoStatus(name)) === "processing") {
        await news;
      }
      // the building's photo now, not the one we waited on: another upload may have
      // replaced it (and the old one "failed"). Still processing: 204, ask again
      const now = await photoStatus((await getPhoto(id)) ?? null);
      return now === "processing"
        ? c.body(null, 204)
        : c.json({ photoStatus: now });
    } finally {
      done.abort(); // whatever ended it: this request waits no more
    }
  }
);

// GET /api/buildings/<id>/photo/events: Server-Sent Events. One response that stays open:
// the status now, then the status again when it changes, then the end (ready, failed, none);
// a comment line every 15 s in between. The browser's EventSource reads it
buildingsApi.get(
  "/:id/photo/events",
  describeRoute({
    responses: {
      200: { description: "text/event-stream: { photoStatus } events" },
      404: problemJson("No such building"),
    },
    summary: "The building's photo status, as it changes",
    tags: ["buildings"],
  }),
  async (c) => {
    const id = c.req.param("id");
    if ((await getPhoto(id)) === undefined) {
      return problem(c, 404, "No such building");
    }
    // no idle timeout for this one: the heartbeat says when it is alive
    getBunServer<Server<undefined>>(c)?.timeout(c.req.raw, 0);
    return streamSSE(c, async (stream) => {
      let count = 0;
      let last = "";
      // an event when the building's photo or its status changed since the last one
      const send = async (photo: string | null, now: string) => {
        if (`${photo} ${now}` !== last) {
          last = `${photo} ${now}`;
          count += 1;
          await stream.writeSSE({
            data: JSON.stringify({ photoStatus: now }),
            id: String(count),
          });
        }
      };
      const done = new AbortController();
      stream.onAbort(() => done.abort()); // the browser went away: stop waiting
      const gone = AbortSignal.any([done.signal, c.req.raw.signal]);
      try {
        // subscribe first, then read the status: nothing the worker says in between is lost.
        // Redis slow or down: the status goes out anyway, and each heartbeat looks again
        await Promise.race([subscribed(), Bun.sleep(SUBSCRIBE_WAIT_MS)]);
        while (!gone.aborted) {
          // the building's photo each time: another upload may have replaced the one we waited on
          // biome-ignore lint/performance/noAwaitInLoops: one look after the other, a wait between
          const photo = (await getPhoto(id)) ?? null;
          // the worker's news for it, or the next heartbeat, whichever comes first
          const tick = AbortSignal.any([
            gone,
            AbortSignal.timeout(HEARTBEAT_MS),
          ]);
          const news = photo
            ? waitForNews(photo, tick)
            : Promise.resolve(false);
          // the current state, on connect too: the worker may have finished before the page
          // asked, and that news was published to nobody
          const now = await photoStatus(photo);
          await send(photo, now);
          if (now !== "processing") {
            return;
          }
          if (!((await news) || gone.aborted)) {
            await stream.write(": heartbeat\n\n");
          }
        }
      } finally {
        done.abort();
      }
      // returning ends the response; the page closes its EventSource, or it would reconnect
    });
  }
);

// GET /api/buildings/<id>/photo (?size=thumbnail for the small WebP): the processed photo, with its type; nosniff (secureHeaders)
// keeps the browser from guessing another type. Never the file as it was sent: until the
// worker has stripped it (step 6), a 404 that says so
buildingsApi.get(
  "/:id/photo",
  describeRoute({
    parameters: [
      {
        in: "query",
        name: "size",
        schema: { enum: ["thumbnail"], type: "string" },
      },
    ],
    responses: {
      200: { description: "The photo: image/jpeg, image/png or image/webp" },
      404: problemJson(
        "No such building, no photo yet, still processing, or failed"
      ),
    },
    summary: "The building's photo",
    tags: ["buildings"],
  }),
  async (c) => {
    const name = await getPhoto(c.req.param("id"));
    if (!name) {
      return problem(c, 404, "No photo yet");
    }
    const status = await photoStatus(name);
    if (status !== "ready") {
      const detail =
        status === "failed"
          ? "The photo could not be processed: upload another"
          : "The photo is still processing";
      return problem(c, 404, detail, { photoStatus: status });
    }
    const served =
      c.req.query("size") === "thumbnail" ? thumbnailName(name) : name;
    const file = photoFile(served);
    return c.body(file.stream(), 200, {
      "Cache-Control": "private, max-age=60",
      "Content-Type": typeOf(served),
    });
  }
);

buildingsApi.post(
  "/",
  requireRole("admin"),
  describeRoute({
    requestBody: jsonBody(NewBuilding),
    responses: {
      201: json("The building, with its id", Building),
      400: problemJson("Not a valid building"),
    },
    summary: "Add a building",
    tags: ["buildings"],
  }),
  async (c) => {
    const result = NewBuilding.safeParse(await c.req.json().catch(() => null));
    if (!result.success) {
      return problem(c, 400, "The building is not valid", {
        errors: fieldErrors(result.error),
      });
    }
    return c.json(await createBuilding(result.data), 201);
  }
);

buildingsApi.delete(
  "/:id",
  requireRole("admin"),
  describeRoute({
    responses: {
      204: { description: "Deleted" },
      404: problemJson("No such building"),
      409: problemJson("The building still has entrances"),
    },
    summary: "Delete a building",
    tags: ["buildings"],
  }),
  async (c) => {
    try {
      if ((await deleteBuilding(c.req.param("id"))) === 0) {
        return problem(c, 404, "No such building");
      }
      return c.body(null, 204);
    } catch (error) {
      // entrances still point at it: the foreign key refuses the delete
      if (isForeignKeyError(error)) {
        return problem(c, 409, "The building still has entrances");
      }
      throw error;
    }
  }
);
