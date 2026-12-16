// apps/server/src/fanout.ts — one room across server instances (week 10, step 7)
// server.publish reaches only the sockets of its own instance. So nothing publishes to a room
// directly: it publishes on Redis, and every instance's subscriber (this one's too) passes it
// to its own sockets. Each socket belongs to one instance: each gets one copy
import type { Server } from "bun";
import { listen, subscribed } from "./photo-news";
import { REDIS_URL, redis } from "./redis";

// Redis pub/sub ignores the database number: bun test (on /1) and a dev server (on /0) on one
// Redis would hear each other's rooms, and the fixtures give both the same route ids. So the
// channel carries the number: chat:0 for the app, chat:1 for the tests
export const CHANNEL = `chat:${new URL(REDIS_URL).pathname.slice(1) || "0"}`;

// this process's Bun servers: one, or two in a test. Bun starts the server from our default
// export, so the code first meets it in a request (chat.ts hands it over at each upgrade)
const servers = new Set<Server<unknown>>();
export const track = (server: Server<unknown> | undefined) =>
  server && servers.add(server);

// anyone can PUBLISH on the channel (redis-cli PUBLISH chat:0 hi): what is not a room's news
// is logged and dropped. A throw here would end the process, every instance's at once
function deliver(text: string) {
  try {
    const { data, topic } = JSON.parse(text) as { data: string; topic: string };
    for (const server of servers) {
      server.publish(topic, data);
    }
  } catch (error) {
    console.error("chat: not a fan-out message:", error);
  }
}

// this process's one subscriber (photo-news.ts) listens to the chat's channel too
listen(CHANNEL, deliver);

// subscribed, or 2 s gone by: with Redis away the subscribe waits for it, and nothing should
// wait longer than that
export const subscribedSoon = () =>
  Promise.race([subscribed(), Bun.sleep(2000)]);

export async function broadcast(topic: string, data: string) {
  // subscribed before the first publish, so this instance hears its own. With Redis away the
  // publish then fails at once (redis.ts) and is logged
  await subscribedSoon();
  await redis.publish(CHANNEL, JSON.stringify({ data, topic }));
}
