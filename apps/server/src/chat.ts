// apps/server/src/chat.ts — a route's chat (week 10): its history over HTTP
// Mounted inside routesApi (routes.ts), so requireUser has run: c.get("user") is there
import { fieldErrors, Message, MessagesQuery } from "@office/shared";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { listMessages } from "./db/messages";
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
