// apps/web/src/queries.ts — every read from the server: a key for the cache, a function that fetches
import type { Message, Page } from "@office/shared";
import { queryOptions } from "@tanstack/react-query";
import { notFound } from "@tanstack/react-router";
import type {
  Building,
  Entrance,
  Route,
  RouteStop,
  User,
} from "field-app-contract/contract";
import { API, apiError, getJson } from "./api";
import { authClient } from "./auth-client";

export type PhotoStatus = "none" | "processing" | "ready" | "failed";

// one page of a list: the page is part of the key, so each page has its own cache entry
// with a q, the full-text search instead: the best matches first, a page at a time
export const buildingsQuery = (offset = 0, limit = 10, q = "") =>
  queryOptions({
    queryFn: () =>
      getJson<Page<Building>>(
        q
          ? `/api/buildings/search?q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}`
          : `/api/buildings?limit=${limit}&offset=${offset}`
      ),
    queryKey: ["buildings", { limit, offset, q }],
  });

// one building, and its photo: none, processing (not stripped yet), ready, or failed; ["buildings", id] sits under ["buildings"]
export const buildingQuery = (id: string) =>
  queryOptions({
    queryFn: async () => {
      const res = await fetch(`${API}/api/buildings/${id}`, {
        credentials: "include",
      });
      if (res.status === 404) {
        throw notFound();
      }
      if (!res.ok) {
        throw await apiError(res, `GET /api/buildings/${id}`);
      }
      return (await res.json()) as Building & { photoStatus: PhotoStatus };
    },
    queryKey: ["buildings", id],
  });

// only the photo's status; ["buildings", id, "photo-status"] sits under ["buildings", id]:
// invalidating the building after an upload asks for it again too
export const photoStatusQuery = (id: string) =>
  queryOptions({
    queryFn: () =>
      getJson<{ photoStatus: PhotoStatus }>(
        `/api/buildings/${id}/photo/status`
      ),
    queryKey: ["buildings", id, "photo-status"],
  });

// long polling: ask with ?wait=1, and the server holds the answer until the worker is done
// with the photo; a 204 is 25 s without news: ask again. Ends when the signal aborts
export async function waitForPhoto(id: string, signal: AbortSignal) {
  for (;;) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: one request after the other is long polling
      const res = await fetch(
        `${API}/api/buildings/${id}/photo/status?wait=1`,
        {
          credentials: "include",
          signal,
        }
      );
      if (res.status === 204) {
        continue;
      }
      if (res.ok) {
        return (await res.json()) as { photoStatus: PhotoStatus };
      }
    } catch (error) {
      if (signal.aborted) {
        throw error; // we left the page
      }
    }
    // the API restarting, or an error answer: wait a little, then ask again
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

export const entrancesQuery = (offset = 0, limit = 10) =>
  queryOptions({
    queryFn: () =>
      getJson<Page<Entrance>>(`/api/entrances?limit=${limit}&offset=${offset}`),
    queryKey: ["entrances", { limit, offset }],
  });

// shortcut: the map and the forms need every row and the seed is far below 100;
// past 100 they would page too (the course's slide on cursors is the upgrade)
export const allBuildingsQuery = buildingsQuery(0, 100);
export const allEntrancesQuery = entrancesQuery(0, 100);

// ["entrances", id] sits under ["entrances"]: invalidating the list reaches it too
export const entranceQuery = (id: string) =>
  queryOptions({
    queryFn: async () => {
      const res = await fetch(`${API}/api/entrances/${id}`, {
        credentials: "include",
      });
      if (res.status === 404) {
        throw notFound();
      }
      if (!res.ok) {
        throw await apiError(res, `GET /api/entrances/${id}`);
      }
      return (await res.json()) as Entrance;
    },
    queryKey: ["entrances", id],
  });

// who is signed in, or null: Better Auth's get-session answers null when nobody is
export const meQuery = queryOptions({
  queryFn: async () => {
    const { data, error } = await authClient.getSession();
    if (error) {
      throw new Error(`GET /api/auth/get-session: ${error.status}`);
    }
    return data?.user ?? null;
  },
  queryKey: ["me"],
});

export const workersQuery = queryOptions({
  queryFn: () => getJson<User[]>("/api/users?role=field"),
  queryKey: ["users", "field"],
});

// the contract calls an assignment a Route; the router has routes of its own
export const assignmentsQuery = queryOptions({
  queryFn: () => getJson<(Route & { stops: RouteStop[] })[]>("/api/routes"),
  queryKey: ["routes"],
});

// one assignment; another worker's is a 404, as a missing one: the page's "No such assignment"
export const assignmentQuery = (id: string) =>
  queryOptions({
    queryFn: async () => {
      const res = await fetch(`${API}/api/routes/${id}`, {
        credentials: "include",
      });
      if (res.status === 404) {
        throw notFound();
      }
      if (!res.ok) {
        throw await apiError(res, `GET /api/routes/${id}`);
      }
      return (await res.json()) as Route & { stops: RouteStop[] };
    },
    queryKey: ["routes", id],
  });

// week 10: an assignment's chat, oldest first; the socket (step 5) adds to this same cache entry
export const messagesQuery = (routeId: string) =>
  queryOptions({
    queryFn: () => getJson<Message[]>(`/api/routes/${routeId}/messages`),
    queryKey: ["routes", routeId, "messages"],
  });
