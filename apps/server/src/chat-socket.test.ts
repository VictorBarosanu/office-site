// apps/server/src/chat-socket.test.ts — the chat's WebSocket on a real Bun server: app.request cannot upgrade
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ChatOut, Message } from "@office/shared";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import { WEB } from "./auth";
import { broadcast, CHANNEL } from "./fanout";
import served from "./index";
import { redis } from "./redis";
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
function connect(
  cookie: string,
  routeId = ANDREIS_ROUTE,
  origin = WEB,
  port = server.port
) {
  const received: ChatOut[] = [];
  const ws = new WebSocket(
    `ws://localhost:${port}/api/routes/${routeId}/chat`,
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
// what a socket received, of one kind: the room also says who is online (step 6)
const only = <T extends ChatOut["type"]>(received: ChatOut[], type: T) =>
  received.filter((out) => out.type === type) as Extract<
    ChatOut,
    { type: T }
  >[];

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
    expect(only(received, "message")).toHaveLength(1);
    expect(only(received, "message")[0]).toMatchObject({
      message: { authorName: "Andrei Ionescu", body: "At Bloc 21 now" },
      type: "message",
    });
  }
  // it has its id, and the history has it: the row came first
  const sent = (received: ChatOut[]) => only(received, "message")[0]?.message;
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
  expect(only(elsewhere.received, "message")).toEqual([]);
  expect(only(worker.received, "message")).toHaveLength(1);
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
  expect(only(worker.received, "error")).toEqual([
    { detail: "Not a message", type: "error" },
    { detail: "Not a message", type: "error" },
  ]);
  expect(only(office.received, "error")).toEqual([]);
  expect(only(office.received, "message")).toEqual([]);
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

// step 6: who is online, who is typing, and what a reconnect fetches
const names = (out: { users: { name: string }[] } | undefined) =>
  out?.users.map((u) => u.name).sort();

test("the room says who is online: on each arrival and departure, to everyone; two tabs are one person", async () => {
  await settle(); // the sockets of the tests above have left
  const office = await connect(irina);
  await settle();
  expect(names(only(office.received, "online").at(-1))).toEqual([
    "Irina Matei",
  ]);
  const worker = await connect(andrei);
  const secondTab = await connect(andrei);
  await settle();
  const both = ["Andrei Ionescu", "Irina Matei"];
  expect(names(only(office.received, "online").at(-1))).toEqual(both);
  expect(names(only(worker.received, "online").at(-1))).toEqual(both);
  secondTab.ws.close();
  await settle();
  expect(names(only(office.received, "online").at(-1))).toEqual(both);
  worker.ws.close();
  await settle();
  expect(names(only(office.received, "online").at(-1))).toEqual([
    "Irina Matei",
  ]);
  office.ws.close();
});

test("typing goes to the room and is never saved", async () => {
  const office = await connect(irina);
  const worker = await connect(andrei);
  const before = await (
    await as(irina)(`/api/routes/${ANDREIS_ROUTE}/messages`)
  ).json();
  worker.ws.send(JSON.stringify({ type: "typing" }));
  await settle();
  expect(only(office.received, "typing")).toEqual([
    {
      type: "typing",
      user: expect.objectContaining({ name: "Andrei Ionescu" }),
    },
  ]);
  const after = await (
    await as(irina)(`/api/routes/${ANDREIS_ROUTE}/messages`)
  ).json();
  expect(after).toEqual(before);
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
  expect(only(worker.received, "error")).toEqual([]);
});

test("a worker who was away fetches what he missed since his last message id, and nothing twice", async () => {
  const office = await connect(irina);
  let worker = await connect(andrei);
  office.ws.send(JSON.stringify({ body: "Are you there?", type: "message" }));
  await settle();
  const last = only(worker.received, "message").at(-1)?.message.id;
  worker.ws.close(); // the tunnel, the lift, a laptop lid
  office.ws.send(JSON.stringify({ body: "Bloc 21 first", type: "message" }));
  office.ws.send(JSON.stringify({ body: "Then Bloc 7", type: "message" }));
  await settle();
  worker = await connect(andrei);
  // the page's reconnect: the socket first, so nothing new slips between, then the history after its last id
  const missed = (await (
    await as(andrei)(`/api/routes/${ANDREIS_ROUTE}/messages?after=${last}`)
  ).json()) as Message[];
  expect(missed.map((m) => m.body)).toEqual(["Bloc 21 first", "Then Bloc 7"]);
  expect(only(worker.received, "message")).toEqual([]);
  office.ws.close();
  worker.ws.close();
});

// step 7: a second instance, as PORT=3001 would start it; one room across both, through Redis
test("two instances, one room: a message reaches both, once each, and both see who is online", async () => {
  const second = Bun.serve({ ...served, port: 0 });
  try {
    await settle();
    const office = await connect(irina);
    const worker = await connect(andrei, ANDREIS_ROUTE, WEB, second.port);
    await settle();
    const both = ["Andrei Ionescu", "Irina Matei"];
    expect(names(only(office.received, "online").at(-1))).toEqual(both);
    expect(names(only(worker.received, "online").at(-1))).toEqual(both);
    office.ws.send(
      JSON.stringify({ body: "Across instances", type: "message" })
    );
    worker.ws.send(JSON.stringify({ type: "typing" }));
    await settle();
    for (const { received } of [office, worker]) {
      expect(only(received, "message").map((m) => m.message.body)).toEqual([
        "Across instances",
      ]);
    }
    expect(only(office.received, "typing")).toHaveLength(1);
    office.ws.close();
    worker.ws.close();
    await settle();
  } finally {
    second.stop(true);
  }
});

test("a message on the fan-out channel that is not a room's news is dropped: the chat still works", async () => {
  const office = await connect(irina);
  const worker = await connect(andrei);
  await redis.publish(CHANNEL, "hello"); // what redis-cli PUBLISH chat:1 hello sends
  worker.ws.send(JSON.stringify({ body: "Still here", type: "message" }));
  await until(() => only(office.received, "message").length === 1);
  expect(only(office.received, "message")[0]?.message.body).toBe("Still here");
  office.ws.close();
  worker.ws.close();
});

// a port nobody listens on: Bun picks one, and gives it back
function freePort() {
  const probe = Bun.serve({ fetch: () => new Response(), port: 0 });
  const { port } = probe;
  probe.stop(true);
  if (!port) {
    throw new Error("Bun gave no port");
  }
  return port;
}

async function listening(port: number, deadline = Date.now() + 10_000) {
  try {
    await fetch(`http://localhost:${port}/`);
  } catch (error) {
    if (Date.now() > deadline) {
      throw error;
    }
    await Bun.sleep(50);
    await listening(port, deadline);
  }
}

// the app as bun run dev starts it, a process of its own on its own port, with the tests'
// environment; this bun, not "bun": on Windows that is a .cmd shim, and killing the shim leaves
// the real process on the port
async function start(port: number) {
  const instance = Bun.spawn([process.execPath, "src/index.tsx"], {
    cwd: `${import.meta.dir}/..`,
    env: { ...Bun.env, PORT: String(port) },
    stderr: "ignore",
    stdout: "ignore",
  });
  await listening(port);
  return instance;
}

// an instance's port is new each run: its online fields go with it
async function forgetInstance(port: number) {
  const key = `online:${ANDREIS_ROUTE}`;
  const [first, ...rest] = (await redis.hkeys(key)).filter((field) =>
    field.startsWith(`${port}|`)
  );
  if (first) {
    await redis.hdel(key, first, ...rest);
  }
}

test("an instance restarted forgets who was on it: nobody stays online for good", async () => {
  const port = freePort();
  let instance = await start(port);
  try {
    const worker = await connect(andrei, ANDREIS_ROUTE, WEB, port);
    await until(() => only(worker.received, "online").length > 0);
    // what bun --watch's restart and Ctrl+C do to the sockets' onClose: it never runs
    instance.kill("SIGKILL");
    await instance.exited;
    instance = await start(port);
    const office = await connect(irina, ANDREIS_ROUTE, WEB, port);
    await until(() => only(office.received, "online").length > 0);
    expect(names(only(office.received, "online").at(-1))).toEqual([
      "Irina Matei",
    ]);
    office.ws.close();
  } finally {
    instance.kill();
    await instance.exited;
    await forgetInstance(port);
  }
});

// a new instance (a bun --watch restart, a second one started) used to subscribe at its first
// join, so a message sent the moment that socket opened reached nobody there
test("a socket on a just-started instance hears a message sent the moment it opens, once", async () => {
  const port = freePort();
  const office = await connect(irina);
  const instance = await start(port);
  try {
    const worker = await connect(andrei, ANDREIS_ROUTE, WEB, port);
    const body = `The moment it opened, ${port}`;
    // sent through the first instance's fan-out, as chat.ts sends a saved message; sent through
    // a socket, the INSERT before it gave the new instance time to subscribe, and it passed
    // without the fix
    await broadcast(
      `route:${ANDREIS_ROUTE}`,
      JSON.stringify({ message: { body, id: 0 }, type: "message" })
    );
    await until(() => only(office.received, "message").length > 0);
    await settle(); // time for a copy that went astray, or a second one
    for (const { received } of [office, worker]) {
      expect(only(received, "message").map((m) => m.message.body)).toEqual([
        body,
      ]);
    }
    office.ws.close();
    worker.ws.close();
  } finally {
    instance.kill();
    await instance.exited;
    await forgetInstance(port);
  }
});
