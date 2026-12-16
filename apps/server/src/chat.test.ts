// apps/server/src/chat.test.ts — a route's chat history: its office and its worker read it, nobody else
import { beforeAll, expect, test } from "bun:test";
import { catchUp, HISTORY, type Message, mergeMessages } from "@office/shared";
import { eq } from "drizzle-orm";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { db } from "./db";
import { addMessage } from "./db/messages";
import { messages, users } from "./db/schema";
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

// step 6: what the page's reconnect runs (the web's history query), here against the real API
const page = async (after?: number) =>
  (await (
    await andrei(after === undefined ? history : `${history}?after=${after}`)
  ).json()) as Message[];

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

test("mergeMessages: the cache and a fetch as one list, oldest first, nothing twice, the gap filled", () => {
  const [first] = saved;
  if (!first) {
    throw new Error("no saved message");
  }
  const at = (id: number) => ({ ...first, body: `#${id}`, id });
  // the cache had 1 and 2, the socket brought 5 after a gap; the catch-up brings 3, 4 and 5
  const merged = mergeMessages([at(1), at(2), at(5)], [at(3), at(4), at(5)]);
  expect(merged.map((m) => m.id)).toEqual([1, 2, 3, 4, 5]);
  expect(mergeMessages([at(2)], [at(1)]).map((m) => m.id)).toEqual([1, 2]);
});

test("a reconnect after more than a page catches up all of it, in order, nothing twice", async () => {
  const before = (await page()).at(-1)?.id ?? 0;
  const office = await userId(IRINA);
  const missed = await db
    .insert(messages)
    .values(
      Array.from({ length: HISTORY * 2 + 50 }, (_, i) => ({
        authorId: office.id,
        body: `Missed ${i + 1}`,
        routeId: ANDREIS_ROUTE,
      }))
    )
    .returning({ id: messages.id });
  const read = await catchUp(page, before);
  expect(read.map((m) => m.id)).toEqual(missed.map((m) => m.id));
  // no id: the latest page only, as the page's first load
  expect(await catchUp(page)).toHaveLength(HISTORY);
});
