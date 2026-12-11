// apps/server/src/surveys.test.ts — a field worker records and reads surveys only at their own stops
import { beforeAll, expect, test } from "bun:test";
import { migrate } from "../scripts/migrate";
import { seed } from "../scripts/seed";
import {
  ANDREI,
  as,
  cookieOf,
  IRINA,
  MARIA,
  PASSWORD,
  postJson,
  signIn,
  verifyEveryone,
} from "./testing";

const ANDREIS_STOP = "2511ddfb-2828-46f5-b23c-39501d862310"; // on Andrei's route (a fixture)
const MARIAS_STOP = "b9f5f8a6-fba7-4613-a6db-2b524235613d"; // on Maria's route (a fixture)
const survey = (entranceId: string, surveyor: string) => ({
  entranceId,
  notes: null,
  surveyedOn: "2026-12-07",
  surveyor,
});
let admin: ReturnType<typeof as>;
let andrei: ReturnType<typeof as>;
let maria: ReturnType<typeof as>;

beforeAll(async () => {
  await migrate();
  await seed(PASSWORD);
  await verifyEveryone();
  admin = as(cookieOf(await signIn(IRINA)));
  andrei = as(cookieOf(await signIn(ANDREI)));
  maria = as(cookieOf(await signIn(MARIA)));
  // Maria records one at her own stop: the row Andrei must never see
  const res = await maria(
    "/api/surveys",
    postJson(survey(MARIAS_STOP, "Maria Stan"))
  );
  expect(res.status).toBe(201);
});

test("a field worker records a survey at a stop of their own route, in their own name", async () => {
  const res = await andrei(
    "/api/surveys",
    postJson(survey(ANDREIS_STOP, "Maria Stan"))
  );
  expect(res.status).toBe(201);
  expect(await res.json()).toMatchObject({ surveyor: "Andrei Ionescu" });
});

test("another worker's entrance is a 404 for a field worker, like one that is not there", async () => {
  const theirs = await andrei(
    "/api/surveys",
    postJson(survey(MARIAS_STOP, "Andrei Ionescu"))
  );
  expect(theirs.status).toBe(404);
  expect(await theirs.json()).toMatchObject({ detail: "No such entrance" });
  const missing = await andrei(
    "/api/surveys",
    postJson(survey(crypto.randomUUID(), "Andrei Ionescu"))
  );
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ detail: "No such entrance" });
});

test("a field worker reads the surveys of their own stops only", async () => {
  const listed = (await (await andrei("/api/surveys")).json()) as {
    items: { entranceId: string }[];
  };
  expect(listed.items.map((s) => s.entranceId)).toEqual([ANDREIS_STOP]);
  const theirs = await andrei(`/api/surveys?entranceId=${MARIAS_STOP}`);
  expect(theirs.status).toBe(404);
  expect(await theirs.json()).toMatchObject({ detail: "No such entrance" });
});

test("an admin still records and reads every survey", async () => {
  const res = await admin(
    "/api/surveys",
    postJson(survey(MARIAS_STOP, "Irina Matei"))
  );
  expect(res.status).toBe(201);
  const listed = (await (await admin("/api/surveys")).json()) as {
    total: number;
  };
  expect(listed.total).toBe(3);
});
