// apps/server/src/chat-socket.test.ts — the chat's WebSocket on a real Bun server: app.request cannot upgrade
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatOut, Message } from "@office/shared";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { WEB } from "./auth";
import served from "./index";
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
const MARIAS_ROUTE = "9e65acb1-4bf7-48c8-a3da-9dc14941cf38"; // a fixture
// what a browser sends to open a socket: the upgrade's headers
const UPGRADE = {
  Connection: "Upgrade",
  "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
  "Sec-WebSocket-Version": "13",
  Upgrade: "websocket",
};
let server: ReturnType<typeof Bun.serve>;
let irina: string;
let andrei: string;
let maria: string;

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
  irina = cookieOf(await signIn(IRINA));
  andrei = cookieOf(await signIn(ANDREI));
  maria = cookieOf(await signIn(MARIA));
  // port 0: any free port; the same fetch and websocket Bun serves from index.tsx
  server = Bun.serve({ ...served, port: 0 });
});

afterAll(() => server.stop(true));

// a socket as this user, from this page; resolves once open, with everything it receives
function connect(cookie: string, routeId = ANDREIS_ROUTE, origin = WEB) {
  const received: ChatOut[] = [];
  const ws = new WebSocket(
    `ws://localhost:${server.port}/api/routes/${routeId}/chat`,
    { headers: { Cookie: cookie, Origin: origin } }
  );
  ws.onmessage = (event) => received.push(JSON.parse(String(event.data)));
  return new Promise<{ received: ChatOut[]; ws: WebSocket }>(
    (resolve, reject) => {
      ws.onopen = () => resolve({ received, ws });
      ws.onerror = () => reject(new Error("the upgrade was refused"));
    }
  );
}

const settle = () => Bun.sleep(150);

test("the upgrade is refused before it happens: signed out 401, another site's page 403, a stranger to the route 404", async () => {
  const chat = `/api/routes/${ANDREIS_ROUTE}/chat`;
  const headers = { ...UPGRADE, Origin: WEB };
  expect((await request(chat, { headers })).status).toBe(401);
  const evil = { ...headers, Cookie: andrei, Origin: "https://evil.example" };
  expect((await request(chat, { headers: evil })).status).toBe(403);
  const stranger = await request(chat, {
    headers: { ...headers, Cookie: maria },
  });
  expect(stranger.status).toBe(404);
  expect(await stranger.json()).toMatchObject({ detail: "No such route" });
  // and on the real server, Maria's socket never opens
  await expect(connect(maria)).rejects.toThrow("refused");
});

test("a message is saved, then sent to everyone in the route's room once, the sender too", async () => {
  const office = await connect(irina);
  const worker = await connect(andrei);
  worker.ws.send(
    JSON.stringify({ body: "  At Bloc 21 now  ", type: "message" })
  );
  await settle();
  for (const { received } of [office, worker]) {
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      message: { authorName: "Andrei Ionescu", body: "At Bloc 21 now" },
      type: "message",
    });
  }
  // it has its id, and the history has it: the row came first
  const sent = (received: ChatOut[]) =>
    (received[0] as { message: Message }).message;
  const history = (await (
    await as(irina)(`/api/routes/${ANDREIS_ROUTE}/messages`)
  ).json()) as Message[];
  expect(history.at(-1)).toEqual(sent(office.received));
  office.ws.close();
  worker.ws.close();
});

test("a room is one route: the office on another route hears nothing", async () => {
  const elsewhere = await connect(irina, MARIAS_ROUTE);
  const worker = await connect(andrei);
  worker.ws.send(JSON.stringify({ body: "Only for Irina", type: "message" }));
  await settle();
  expect(elsewhere.received).toEqual([]);
  expect(worker.received).toHaveLength(1);
  elsewhere.ws.close();
  worker.ws.close();
});

test("a message that is not one goes back to its sender only, and nothing is saved", async () => {
  const office = await connect(irina);
  const worker = await connect(andrei);
  const before = await as(irina)(`/api/routes/${ANDREIS_ROUTE}/messages`);
  worker.ws.send(JSON.stringify({ body: "   ", type: "message" }));
  worker.ws.send("hello?");
  await settle();
  expect(worker.received).toEqual([
    { detail: "Not a message", type: "error" },
    { detail: "Not a message", type: "error" },
  ]);
  expect(office.received).toEqual([]);
  const after = await as(irina)(`/api/routes/${ANDREIS_ROUTE}/messages`);
  expect(await after.json()).toEqual(await before.json());
  office.ws.close();
  worker.ws.close();
});

// waits for what a test needs, not a fixed time: polls until it holds, or fails after 5 s
async function until(
  holds: () => boolean,
  deadline = Date.now() + 5000
): Promise<void> {
  if (holds()) {
    return;
  }
  if (Date.now() > deadline) {
    throw new Error("still waiting after 5 s");
  }
  await Bun.sleep(10);
  return until(holds, deadline);
}

test("messages sent at once are saved and heard in the order they were sent", async () => {
  const office = await connect(irina);
  const worker = await connect(andrei);
  const bodies = Array.from({ length: 10 }, (_, i) => `Stop ${i + 1}`);
  for (const body of bodies) {
    worker.ws.send(JSON.stringify({ body, type: "message" }));
  }
  const heard = () => office.received.filter((out) => out.type === "message");
  await until(() => heard().length === bodies.length);
  const messages = heard().map((out) => (out as { message: Message }).message);
  expect(messages.map((m) => m.body)).toEqual(bodies);
  const ids = messages.map((m) => m.id);
  expect(ids).toEqual(ids.toSorted((a, b) => a - b));
  office.ws.close();
  worker.ws.close();
});

test("a frame over 16 KiB closes the socket: the server never reads it", async () => {
  const worker = await connect(andrei);
  const closed = new Promise<number>((resolve) => {
    worker.ws.onclose = (event) => resolve(event.code);
  });
  worker.ws.send(JSON.stringify({ body: "x".repeat(20_000), type: "message" }));
  expect([1006, 1009]).toContain(await closed);
  expect(worker.received).toEqual([]);
});
