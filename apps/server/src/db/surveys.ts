// apps/server/src/db/surveys.ts — the queries for surveys; routes call these functions
import type { NewSurvey, Page, PageQuery, Survey } from "@office/shared";
import { and, asc, count, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { routeStops, routes, surveys } from "./schema";

// the entrances on a field worker's routes: the only ones they may survey or read
const stopsOf = (workerId: string, entranceId?: string) =>
  db
    .select({ entranceId: routeStops.entranceId })
    .from(routeStops)
    .innerJoin(routes, eq(routes.id, routeStops.routeId))
    .where(
      and(
        eq(routes.workerId, workerId),
        entranceId ? eq(routeStops.entranceId, entranceId) : undefined
      )
    );

// is this entrance a stop on one of this worker's routes?
export async function isStopOf(entranceId: string, workerId: string) {
  const [stop] = await stopsOf(workerId, entranceId).limit(1);
  return stop !== undefined;
}

// no timestamps here: surveyedOn is a date, and mode "string" gives it back as 2026-11-25
// workerId: a field worker's, so only their stops' surveys; none for an admin
export async function listSurveys(
  { limit, offset }: PageQuery,
  entranceId?: string,
  workerId?: string
): Promise<Page<Survey>> {
  const where = and(
    entranceId ? eq(surveys.entranceId, entranceId) : undefined,
    workerId ? inArray(surveys.entranceId, stopsOf(workerId)) : undefined
  );
  const items = await db
    .select()
    .from(surveys)
    .where(where)
    .orderBy(asc(surveys.surveyedOn), asc(surveys.id))
    .limit(limit)
    .offset(offset);
  const [counted] = await db.select({ n: count() }).from(surveys).where(where);
  return { items, limit, offset, total: counted?.n ?? 0 };
}

export async function createSurvey(survey: NewSurvey): Promise<Survey> {
  const [created] = await db.insert(surveys).values(survey).returning();
  if (!created) {
    throw new Error("INSERT … RETURNING gave back no row");
  }
  return created;
}
