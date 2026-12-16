// apps/server/scripts/chat-demo.ts — one room, two server instances (week 10, step 7)
// bun run chat-demo [first port] [second port]: Irina joins on the first, Andrei on the second,
// both in Andrei's route's chat; Irina says hello, and each says what reached them
const [first = "3000", second = "3001"] = Bun.argv.slice(2);
// the web's address: the server opens a socket only for a page of ORIGINS (auth.ts)
const ORIGIN = "http://localhost:5173";
const password = Bun.env.SEED_PASSWORD;
if (!password) {
  throw new Error("Set SEED_PASSWORD in apps/server/.env: the seed's password");
}

async function signIn(port: string, email: string) {
  const res = await fetch(`http://localhost:${port}/api/auth/sign-in/email`, {
    body: JSON.stringify({ email, password }),
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    method: "POST",
  });
  if (!res.ok) {
    throw new Error(`${email} could not sign in on :${port}: ${res.status}`);
  }
  return res.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function join(port: string, cookie: string, who: string, routeId: string) {
  const got: string[] = [];
  const online = new Set<string>(); // everyone an "online" frame has named
  const ws = new WebSocket(
    `ws://localhost:${port}/api/routes/${routeId}/chat`,
    { headers: { Cookie: cookie, Origin: ORIGIN } }
  );
  ws.onmessage = (event) => {
    const out = JSON.parse(String(event.data));
    if (out.type === "online") {
      for (const user of out.users) {
        online.add(user.name);
      }
    } else if (out.type === "message") {
      got.push(out.message.body);
      console.log(`${who} (:${port}) got: ${out.message.body}`);
    }
  };
  return new Promise<{ got: string[]; online: Set<string>; ws: WebSocket }>(
    (resolve, reject) => {
      ws.onopen = () => resolve({ got, online, ws });
      ws.onerror = () =>
        reject(new Error(`${who}'s socket on :${port} failed`));
    }
  );
}

const irinaCookie = await signIn(first, "irina.matei@example.com");
const andreiCookie = await signIn(second, "andrei.ionescu@example.com");
// Andrei's first route: both of them may be in its chat
const routes = (await (
  await fetch(`http://localhost:${second}/api/routes`, {
    headers: { Cookie: andreiCookie },
  })
).json()) as { id: string; name: string }[];
const [route] = routes;
if (!route) {
  throw new Error("Andrei has no route: bun run db:seed");
}
console.log(`Room: ${route.name}`);
const irina = await join(first, irinaCookie, "Irina", route.id);
const andrei = await join(second, andreiCookie, "Andrei", route.id);
// the room is ready when Irina hears that Andrei is online: his instance's news reaches hers.
// Before the fan-out it never does: 2 s, then she sends anyway
async function until(holds: () => boolean, deadline: number): Promise<void> {
  if (holds() || Date.now() > deadline) {
    return;
  }
  await Bun.sleep(20);
  return until(holds, deadline);
}
await until(() => irina.online.has("Andrei Ionescu"), Date.now() + 2000);
const hello = `Hello from :${first}, ${new Date().toISOString().slice(11, 19)}`;
console.log(`Irina (:${first}) sends: ${hello}`);
irina.ws.send(JSON.stringify({ body: hello, type: "message" }));
await Bun.sleep(1000);
console.log(
  `Irina got ${irina.got.length}, Andrei got ${andrei.got.length} (each should get 1)`
);
irina.ws.close();
andrei.ws.close();
