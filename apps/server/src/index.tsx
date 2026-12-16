// src/index.tsx — the office site

import { readdir } from "node:fs/promises";
import { getConnInfo, serveStatic, websocket } from "@hono/bun";
import { Scalar } from "@scalar/hono-api-reference";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { csrf } from "hono/csrf";
import { HTTPException } from "hono/http-exception";
import { logger } from "hono/logger";
import { secureHeaders } from "hono/secure-headers";
import { openAPIRouteHandler } from "hono-openapi";
import { auth, ORIGINS } from "./auth";
import { buildingsApi } from "./buildings";
import { team } from "./data";
import { entrancesApi } from "./entrances";
import { etaPages } from "./eta-pages";
import { subscribed } from "./photo-news";
import { problem } from "./problem";
import { routesApi } from "./routes";
import { stringPages } from "./string-pages";
import { surveysApi } from "./surveys";
import { usersApi } from "./users";
import { Layout } from "./views/Layout";

interface Env {
  Variables: { requestId: string };
}
const app = new Hono<Env>();
app.use(logger());

app.use(async (c, next) => {
  const started = performance.now();
  c.set("requestId", crypto.randomUUID().slice(0, 8));
  await next();
  const ms = (performance.now() - started).toFixed(1);
  c.header("X-Request-Id", c.get("requestId"));
  c.header("X-Response-Time", `${ms}ms`);
});

// credentials: the browser sends the session cookie to the API, and lets the page read the answer;
// origin: only the pages of ORIGINS may (an exact list: never "*", never the request's own Origin)
app.use("/api/*", cors({ credentials: true, origin: ORIGINS }));
// CSRF: a write any page can send without asking first (a form, text/plain, multipart: no
// preflight, and the browser adds the cookie) is refused unless its Origin is in ORIGINS;
// a JSON write already needs CORS's preflight. With SameSite=Lax, that is the whole defence
app.use("/api/*", csrf({ origin: ORIGINS }));

// security headers on every answer: Hono's defaults (nosniff, no Referer, …) plus a CSP
// default-src 'self': scripts, styles, images and fetches only from this server;
// frame-ancestors 'none' and X-Frame-Options DENY: no other page may put ours in a frame
const pageHeaders = secureHeaders({
  contentSecurityPolicy: {
    baseUri: ["'self'"],
    defaultSrc: ["'self'"],
    frameAncestors: ["'none'"],
    objectSrc: ["'none'"],
  },
  // the web app (another port, the same site: localhost) shows the API's photos (step 5)
  crossOriginResourcePolicy: "same-site",
  xFrameOptions: "DENY",
});
// the docs page runs Scalar: its script from the pinned CDN release, the page's one inline
// script by its hash (it changes only when the Scalar package does), and Scalar's own styles
const docsHeaders = secureHeaders({
  contentSecurityPolicy: {
    baseUri: ["'self'"],
    defaultSrc: ["'self'"],
    fontSrc: ["'self'", "https://fonts.scalar.com"],
    frameAncestors: ["'none'"],
    imgSrc: ["'self'", "data:"],
    objectSrc: ["'none'"],
    scriptSrc: [
      "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.82.0",
      "'sha256-y3JuK11w+m3hsGJCoMKPbLbkK8MYD7z2HhfGIOZZPNc='",
    ],
    styleSrc: ["'self'", "'unsafe-inline'"],
  },
  xFrameOptions: "DENY",
});
app.use((c, next) =>
  c.req.path === "/api/docs" ? docsHeaders(c, next) : pageHeaders(c, next)
);

app.use("*", serveStatic({ root: "./public" }));

app.get("/", (c) => {
  const name = c.req.query("name") ?? "stranger";
  return c.html(
    <Layout title="Home">
      <h1>Hello, {name}!</h1>
      <p>The office side of the building survey.</p>
    </Layout>
  );
});

app.get("/team", (c) =>
  c.html(
    <Layout title="Team">
      <h1>Team</h1>
      <ul>
        {team.map((member) => (
          <li key={member}>{member}</li>
        ))}
      </ul>
    </Layout>
  )
);
app.get("/echo", (c) => c.json({ hello: c.req.query("name") ?? "stranger" }));
app.post("/echo", async (c) => {
  const body = await c.req.text();
  return c.json({ contentType: c.req.header("content-type"), youSent: body });
});
app.get("/time", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ now: new Date().toISOString() });
});

// step 3: responses by hand
app.get("/api/status", (c) =>
  c.json({
    ok: true,
    requestId: c.get("requestId"),
    uptime: Math.round(process.uptime()),
  })
);
app.get("/hello", (c) =>
  c.html(`<h1>Hello, ${c.req.query("name") ?? "stranger"}!</h1>`)
);
app.get("/teapot", (c) => {
  c.header("X-Brewed-By", "Hono");
  return c.text("I'm a teapot\n", 418);
});
app.get("/home", (c) => c.redirect("/"));

// step 4: pages from strings
app.route("/strings", stringPages);

// step 5: pages from an engine
app.route("/eta", etaPages);

app.get("/files", async (c) => {
  const names = await readdir("./public");
  const files = names.map((name) => ({
    name,
    size: Bun.file(`./public/${name}`).size,
  }));
  return c.html(
    <Layout title="Files">
      <h1>public/</h1>
      <ul>
        {files.map((file) => (
          <li key={file.name}>
            <a href={`/${file.name}`}>{file.name}</a> — {file.size} bytes
          </li>
        ))}
      </ul>
    </Layout>
  );
});
app.get("/about", (c) =>
  c.html(
    <Layout title="About">
      <h1>About</h1>
      <p>
        The office site plans building surveys, assigns them and reads what the
        field app sends back.
      </p>
    </Layout>
  )
);

// under /api/ a problem+json; everywhere else the HTML page
app.notFound((c) =>
  c.req.path.startsWith("/api/")
    ? problem(c, 404, `No route at ${c.req.method} ${c.req.path}`)
    : c.html(
        <Layout title="Not found">
          <h1>404 — nothing here</h1>
          <p>
            No page at <code>{c.req.path}</code>. <a href="/">Back home</a>
          </p>
        </Layout>,
        404
      )
);

app.onError((err, c) => {
  // csrf's refusal (above) is thrown: a 403, not a 500
  if (err instanceof HTTPException && err.status === 403) {
    return problem(c, 403, "This request did not come from one of our pages");
  }
  console.error(`[${c.get("requestId")}]`, err.message);
  // the client gets the request id, never the error's message
  if (c.req.path.startsWith("/api/")) {
    return problem(
      c,
      500,
      `Request ${c.get("requestId")} failed. It has been logged.`
    );
  }
  return c.html(
    <Layout title="Error">
      <h1>Something broke</h1>
      <p>Request {c.get("requestId")} failed. It has been logged.</p>
    </Layout>,
    500
  );
});

app.get("/boom", () => {
  throw new Error("Boom: a test error");
});

// every /api/auth/* request is Better Auth's: sign-in/email, sign-out, get-session, …
// Better Auth counts sign-ins per address, read from X-Forwarded-For, which any client can
// send: so we write it ourselves, from the socket. (Behind a real proxy, drop this and list
// the proxy in Better Auth's advanced.ipAddress.trustedProxies.)
app.on(["GET", "POST"], "/api/auth/*", (c) => {
  const req = new Request(c.req.raw);
  const ip =
    c.env && typeof c.env === "object" && "server" in c.env
      ? (getConnInfo(c).remote.address ?? "")
      : "127.0.0.1";
  req.headers.set("X-Forwarded-For", ip);
  return auth.handler(req);
});
app.route("/api/buildings", buildingsApi);
app.route("/api/entrances", entrancesApi);
app.route("/api/surveys", surveysApi);
app.route("/api/users", usersApi);
app.route("/api/routes", routesApi);

// the OpenAPI document, written from every describeRoute above, and a page that reads it
app.get(
  "/api/openapi.json",
  openAPIRouteHandler(app, {
    documentation: {
      components: {
        securitySchemes: {
          session: {
            in: "cookie",
            name: "better-auth.session_token",
            type: "apiKey",
          },
        },
      },
      info: { title: "The office API", version: "1.0.0" },
      // every operation wants the cookie, but those that say security: []
      security: [{ session: [] }],
    },
  })
);
// the page's script pinned too, to the release of the package above (0.12.23 came with 1.82.0)
app.get(
  "/api/docs",
  Scalar({
    cdn: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.82.0",
    url: "/api/openapi.json",
  })
);

// subscribed from the start, not at the first join: a message published before this instance
// subscribes reaches nobody here. Not awaited, so Redis away at boot leaves the API up; the
// subscriber resets on failure, and the next wait or join tries again
subscribed().catch((error) =>
  console.error(
    "pub/sub: not subscribed at startup; the first join tries again:",
    error
  )
);

// Bun serves the default export: fetch answers HTTP, websocket runs the sockets it upgrades
// (week 10), each frame at most 16 KiB (Bun's default is 16 MB; a message is 2000 characters).
// The tests call the Hono app itself, and serve this same object on a port of their own
const server = {
  fetch: app.fetch,
  websocket: { ...websocket, maxPayloadLength: 16 * 1024 },
};
export default server;
export { app };
