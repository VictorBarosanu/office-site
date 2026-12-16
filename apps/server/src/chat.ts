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
import { type SignedIn, workerOf } from "./guards";
import { json, problemJson } from "./openapi";
import { problem } from "./problem";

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

// who is online in each room, with how many sockets each has open (two tabs are one person)
// shortcut: in this process's memory, so a second server instance has its own list (step 7)
const online = new Map<
  string,
  Map<string, { name: string; sockets: number }>
>();
function join(routeId: string, user: ChatUser, change: 1 | -1) {
  const people = online.get(routeId) ?? new Map();
  const sockets = (people.get(user.id)?.sockets ?? 0) + change;
  if (sockets > 0) {
    people.set(user.id, { name: user.name, sockets });
  } else {
    people.delete(user.id);
  }
  online.set(routeId, people);
  return [...people].map(([id, { name }]) => ({ id, name }));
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
  upgradeWebSocket((c) => {
    const user = c.get("user");
    const routeId = c.req.param("id") ?? "";
    // Bun's server: server.publish sends to every socket in a room, the sender's too
    const server = getBunServer<Server<unknown>>(c);
    const me = { id: user.id, name: user.name };
    // the whole list on every change, to everyone: the newcomer learns who is already here
    const publishOnline = (change: 1 | -1) =>
      server?.publish(
        room(routeId),
        text({ type: "online", users: join(routeId, me, change) })
      );
    return {
      // Bun has already taken a closed socket out of its rooms: the others hear who left
      onClose() {
        publishOnline(-1);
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
          server?.publish(room(routeId), text({ type: "typing", user: me }));
          return;
        }
        // saved first: a message the room sees always has its id, and is in the history.
        // Nobody awaits a socket's handlers: a throw here would be an unhandled rejection,
        // which ends Bun's process; so a failed save is caught and told to the sender
        let message: Message;
        try {
          message = await addMessage(routeId, user, parsed.data.body);
        } catch (error) {
          console.error("chat: a message was not saved:", error);
          ws.send(text({ detail: "Not saved: try again", type: "error" }));
          return;
        }
        server?.publish(room(routeId), text({ message, type: "message" }));
      }),
      onOpen(_event, ws) {
        ws.raw?.subscribe(room(routeId));
        publishOnline(1);
      },
    };
  })
);
