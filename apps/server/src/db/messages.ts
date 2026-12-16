// apps/server/src/db/messages.ts — a route's chat messages: saved here before anyone is sent one
import type { Message } from "@office/shared";
import { and, asc, desc, eq, gt } from "drizzle-orm";
import { db } from "../db";
import { iso } from "./iso";
import { messages, users } from "./schema";

// one page of history; a client that gets a full page after an id asks again after the last one
export const HISTORY = 100;

const columns = {
  authorId: messages.authorId,
  authorName: users.name,
  body: messages.body,
  createdAt: messages.createdAt,
  id: messages.id,
  routeId: messages.routeId,
};

// after an id: the next ones, oldest first; no id: the latest page, still oldest first
export async function listMessages(
  routeId: string,
  after?: number
): Promise<Message[]> {
  const rows = await db
    .select(columns)
    .from(messages)
    .innerJoin(users, eq(users.id, messages.authorId))
    .where(
      and(
        eq(messages.routeId, routeId),
        after === undefined ? undefined : gt(messages.id, after)
      )
    )
    .orderBy(after === undefined ? desc(messages.id) : asc(messages.id))
    .limit(HISTORY);
  return (after === undefined ? rows.reverse() : rows).map(iso);
}

// the row first: a message is only ever sent once it has its id (step 5)
export async function addMessage(
  routeId: string,
  author: { id: string; name: string },
  body: string
): Promise<Message> {
  const [row] = await db
    .insert(messages)
    .values({ authorId: author.id, body, routeId })
    .returning();
  if (!row) {
    throw new Error("INSERT … RETURNING gave back no row");
  }
  return iso({ ...row, authorName: author.name });
}
