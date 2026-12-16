// apps/server/src/chat.ts — a route's chat (week 10): its history over HTTP, then a WebSocket
// Mounted inside routesApi (routes.ts), so requireUser has run: c.get("user") is there

import { getBunServer, upgradeWebSocket } from "@hono/bun";
import {
  ChatIn,
  type ChatOut,
  type ChatUser,
  fieldErrors,
  Message,
  MessagesQuery,
} from "@office/shared";
import type { Server } from "bun";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { WSContext } from "hono/ws";
import { describeRoute } from "hono-openapi";
import { ORIGINS } from "./auth";
import { addMessage, listMessages } from "./db/messages";
import { getRoute } from "./db/routes";
import { broadcast, subscribedSoon, track } from "./fanout";
import { type SignedIn, workerOf } from "./guards";
import { json, problemJson } from "./openapi";
import { problem } from "./problem";
import { redis } from "./redis";

export const chatApi = new Hono<SignedIn>();

// the same check as GET /api/routes/:id: the office sees every route's chat, a field worker
// only their own; anyone else gets the 404 a missing route gets
chatApi.get(
  "/:id/messages",
  describeRoute({
    parameters: [
      {
        in: "query",
        name: "after",
        schema: { maximum: 2_147_483_647, minimum: 0, type: "integer" },
      },
    ],
    responses: {
      200: json("The messages, oldest first", Message.array()),
      400: problemJson("after is not a message id"),
      404: problemJson("No such route"),
    },
    summary: "A route's chat history",
    tags: ["routes"],
  }),
  async (c) => {
    const query = MessagesQuery.safeParse(c.req.query());
    if (!query.success) {
      return problem(c, 400, "after is not a message id", {
        errors: fieldErrors(query.error),
      });
    }
    const route = await getRoute(c.req.param("id"), workerOf(c.get("user")));
    if (!route) {
      return problem(c, 404, "No such route");
    }
    return c.json(await listMessages(route.id, query.data.after));
  }
);

// a route's room: a Bun topic. Every socket subscribed to it gets what is published to it
const room = (routeId: string) => `route:${routeId}`;
const text = (out: ChatOut) => JSON.stringify(out);

// who is online in each room: a Redis hash per route, one field per instance and person, its
// value that person's open sockets there (two tabs are one person), so every instance reads the
// same list. A restart (bun --watch on a save, Ctrl+C) runs no onClose: so an instance is its
// port, and at its first join after a start it forgets the counts it had on that port.
// shortcut: an instance that never comes back on its port leaves its counts behind; a TTL
// refreshed by a heartbeat is the fix
const INSTANCE = Bun.env.PORT ?? "3000";
const mine = (field: string) => field.startsWith(`${INSTANCE}|`);
// shortcut: KEYS walks all of Redis, fine for the lab's; SCAN for a big one
async function forgetMine() {
  const keys = await redis.keys("online:*");
  await Promise.all(
    keys.map(async (key) => {
      const [first, ...rest] = (await redis.hkeys(key)).filter(mine);
      if (first) {
        await redis.hdel(key, first, ...rest);
      }
    })
  );
}
let forgotten: Promise<void> | undefined;

async function join(routeId: string, user: ChatUser, change: 1 | -1) {
  forgotten ??= forgetMine().catch((error) => {
    forgotten = undefined; // Redis away: the next join tries again
    throw error;
  });
  await forgotten;
  const key = `online:${routeId}`;
  await redis.hincrby(key, `${INSTANCE}|${JSON.stringify(user)}`, change);
  // a field at 0 is nobody; never HDEL it: another tab may have just counted itself in
  const counts = await redis.hgetall(key);
  const people = new Map<string, ChatUser>();
  for (const [field, sockets] of Object.entries(counts)) {
    if (Number(sockets) > 0) {
      const person = JSON.parse(
        field.slice(field.indexOf("|") + 1)
      ) as ChatUser;
      people.set(person.id, person);
    }
  }
  return [...people.values()];
}

// one at a time, in the order they came: Hono's Bun adapter does not await a socket's
// handlers, so two messages sent at once would be saved at once, and could take their ids
// out of order. The catch is the last net: an unhandled rejection ends Bun's process
function inOrder<A extends unknown[]>(handle: (...args: A) => Promise<void>) {
  let queue = Promise.resolve();
  return (...args: A) => {
    queue = queue
      .then(() => handle(...args))
      .catch((error) => console.error("chat:", error));
  };
}

// both checks answer before the upgrade, as plain HTTP: once upgraded, there is no status code
const fromOurPages = createMiddleware<SignedIn>(async (c, next) => {
  // CORS does not cover WebSockets: any site's page may open one to us, and the browser adds
  // our cookie. The Origin header is the browser's word on which page asked
  if (!ORIGINS.includes(c.req.header("Origin") ?? "")) {
    return problem(c, 403, "This request did not come from one of our pages");
  }
  await next();
});
const ourRoute = createMiddleware<SignedIn>(async (c, next) => {
  if (!(await getRoute(c.req.param("id") ?? "", workerOf(c.get("user"))))) {
    return problem(c, 404, "No such route");
  }
  await next();
});

chatApi.get(
  "/:id/chat",
  fromOurPages,
  ourRoute,
  upgradeWebSocket(async (c) => {
    // the socket opens once this instance is subscribed: the room's news from now on reaches it,
    // and what the page fetches when its socket opens covers everything said before. Redis away:
    // it opens anyway after 2 s, and the room's news is logged as not sent
    await subscribedSoon().catch(() => undefined);
    const user = c.get("user");
    const routeId = c.req.param("id") ?? "";
    // this instance's Bun server: the fan-out hands each room's news to its sockets
    track(getBunServer<Server<unknown>>(c));
    const me = { id: user.id, name: user.name };
    // everything for the room goes through Redis, to every instance (step 7)
    const toRoom = (out: ChatOut) => broadcast(room(routeId), text(out));
    // the whole list on every change, to everyone: the newcomer learns who is already here.
    // Nobody awaits a socket's handlers: a failure (Redis or Postgres away) is logged here,
    // or it would be an unhandled rejection
    const publishOnline = async (change: 1 | -1) => {
      try {
        await toRoom({
          type: "online",
          users: await join(routeId, me, change),
        });
      } catch (error) {
        console.error("chat: the online list was not sent:", error);
      }
    };
    return {
      // Bun has already taken a closed socket out of its rooms: the others hear who left
      async onClose() {
        await publishOnline(-1);
      },
      onMessage: inOrder(async (event: MessageEvent, ws: WSContext) => {
        let sent: unknown;
        try {
          sent = JSON.parse(String(event.data));
        } catch {
          sent = null;
        }
        const parsed = ChatIn.safeParse(sent);
        if (!parsed.success) {
          ws.send(text({ detail: "Not a message", type: "error" }));
          return;
        }
        // typing is news for a moment, never a row
        if (parsed.data.type === "typing") {
          await toRoom({ type: "typing", user: me }).catch(() => undefined);
          return;
        }
        // saved first: a message the room sees always has its id, and is in the history
        let message: Message;
        try {
          message = await addMessage(routeId, user, parsed.data.body);
        } catch (error) {
          console.error("chat: a message was not saved:", error);
          ws.send(text({ detail: "Not saved: try again", type: "error" }));
          return;
        }
        // saved but not sent (Redis away): the room gets it at its next refetch
        await toRoom({ message, type: "message" }).catch((error) =>
          console.error("chat: a saved message was not sent:", error)
        );
      }),
      async onOpen(_event, ws) {
        ws.raw?.subscribe(room(routeId));
        await publishOnline(1);
      },
    };
  })
);
