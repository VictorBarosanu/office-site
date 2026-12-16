// apps/server/src/chat.test.ts — a route's chat history: its office and its worker read it, nobody else
import { beforeAll, expect, test } from "bun:test";
import type { Message } from "@office/shared";
import { eq } from "drizzle-orm";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { db } from "./db";
import { addMessage } from "./db/messages";
import { users } from "./db/schema";
import {
  ANDREI,
  as,
  cookieOf,
  IRINA,
  MARIA,
  PASSWORD,
  request,
  signIn,
  verifyEveryone,
} from "./testing";

const ANDREIS_ROUTE = "f6f2d1fd-0221-48d5-8fb8-bc54c9100830"; // a fixture: Irina's, to Andrei
const history = `/api/routes/${ANDREIS_ROUTE}/messages`;
let irina: ReturnType<typeof as>;
let andrei: ReturnType<typeof as>;
let maria: ReturnType<typeof as>;
let saved: Message[];

const userId = async (email: string) => {
  const [user] = await db.select().from(users).where(eq(users.email, email));
  if (!user) {
    throw new Error(`no fixture user ${email}`);
  }
  return user;
};

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
  irina = as(cookieOf(await signIn(IRINA)));
  andrei = as(cookieOf(await signIn(ANDREI)));
  maria = as(cookieOf(await signIn(MARIA)));
  const office = await userId(IRINA);
  const worker = await userId(ANDREI);
  saved = [
    await addMessage(ANDREIS_ROUTE, office, "Start with Bloc 21, please"),
    await addMessage(ANDREIS_ROUTE, worker, "On my way"),
    await addMessage(ANDREIS_ROUTE, office, "Thanks!"),
  ];
});

test("the route's worker and the office read its history, oldest first, with each author's name", async () => {
  const answers = await Promise.all([andrei(history), irina(history)]);
  for (const res of answers) {
    expect(res.status).toBe(200);
  }
  const reads = (await Promise.all(
    answers.map((res) => res.json())
  )) as Message[][];
  for (const read of reads) {
    expect(read.map((m) => m.body)).toEqual([
      "Start with Bloc 21, please",
      "On my way",
      "Thanks!",
    ]);
    expect(read.map((m) => m.authorName)).toEqual([
      "Irina Matei",
      "Andrei Ionescu",
      "Irina Matei",
    ]);
  }
});

test("?after=<id> answers only what came after it: what a reconnect missed", async () => {
  const [first, ...later] = saved;
  const read = (await (
    await andrei(`${history}?after=${first?.id}`)
  ).json()) as Message[];
  expect(read.map((m) => m.id)).toEqual(later.map((m) => m.id));
  const none = await andrei(`${history}?after=${saved.at(-1)?.id}`);
  expect((await none.json()) as Message[]).toEqual([]);
  expect((await andrei(`${history}?after=last`)).status).toBe(400);
  // beyond the id column: a 400 too, not the database's 500
  expect((await andrei(`${history}?after=99999999999`)).status).toBe(400);
});

test("another worker's route chat is a 404, the same as a route that is not there", async () => {
  const res = await maria(history);
  expect(res.status).toBe(404);
  expect(await res.json()).toMatchObject({ detail: "No such route" });
  expect(
    (await irina(`/api/routes/${crypto.randomUUID()}/messages`)).status
  ).toBe(404);
});

test("signed out, the history is a 401", async () => {
  expect((await request(history)).status).toBe(401);
});
