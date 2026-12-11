// apps/server/scripts/load.ts — bun run load: 10 s of searches against the running server, as one signed-in user
// the same in PowerShell, Git Bash and WSL; start the server first (bun run dev)
import autocannon from "autocannon";

const API = "http://localhost:3000";
const WEB = "http://localhost:5173";
// the seeded admin, with the seed's password from .env
const signIn = await fetch(`${API}/api/auth/sign-in/email`, {
  body: JSON.stringify({
    email: "irina.matei@example.com",
    password: Bun.env.SEED_PASSWORD,
  }),
  headers: { "Content-Type": "application/json", Origin: WEB },
  method: "POST",
});
if (!signIn.ok) {
  throw new Error(`Sign-in answered ${signIn.status}: is the server running?`);
}
const cookie = signIn.headers
  .getSetCookie()
  .map((c) => c.split(";")[0])
  .join("; ");

const path = process.argv[2] ?? "/api/buildings/search?q=bloc";
const result = await autocannon({
  connections: 10,
  duration: 10,
  headers: { cookie },
  url: `${API}${path}`,
});
console.log(`GET ${path}: 10 connections, 10 s`);
console.log(
  `requests/s ${Math.round(result.requests.average)} | p50 ${result.latency.p50} ms | p99 ${result.latency.p99} ms`
);
const answers = Object.entries(result.statusCodeStats ?? {})
  .map(([code, { count }]) => `${code}: ${count}`)
  .join(" | ");
console.log(`${answers} | errors: ${result.errors}`);
