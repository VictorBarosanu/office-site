// apps/server/src/surveys.ts — the surveys API; the SQL lives in src/db/
import { fieldErrors, NewSurvey, PageQuery, Survey } from "@office/shared";
import type { User } from "field-app-contract/contract";
import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { isForeignKeyError } from "./db/errors";
import { createSurvey, isStopOf, listSurveys } from "./db/surveys";
import { requireUser, type SignedIn } from "./guards";
import {
  json,
  jsonBody,
  pageJson,
  pageParameters,
  problemJson,
} from "./openapi";
import { problem } from "./problem";

export const surveysApi = new Hono<SignedIn>();

// every route below: signed-in users only (401 otherwise)
surveysApi.use(requireUser);

// a field worker reaches only the entrances on their own routes; an admin, every one
const workerOf = (user: User) => (user.role === "field" ? user.id : undefined);

// another worker's entrance answers like a missing one: a field worker learns nothing
const NO_SUCH_ENTRANCE = "No such entrance";

// GET /api/surveys?entranceId=<id>&limit=10&offset=0: one entrance's surveys, a page
surveysApi.get(
  "/",
  describeRoute({
    parameters: [
      ...(pageParameters ?? []),
      {
        in: "query",
        name: "entranceId",
        schema: { format: "uuid", type: "string" },
      },
    ],
    responses: {
      200: pageJson("One page of surveys, oldest first", Survey),
      400: problemJson("A bad limit or offset"),
      404: problemJson("No such entrance on your routes (a field worker)"),
    },
    summary: "List the surveys",
    tags: ["surveys"],
  }),
  async (c) => {
    const page = PageQuery.safeParse(c.req.query());
    if (!page.success) {
      return problem(c, 400, "limit is 1 to 100, offset 0 or more", {
        errors: fieldErrors(page.error),
      });
    }
    const entranceId = c.req.query("entranceId");
    const workerId = workerOf(c.get("user"));
    if (workerId && entranceId && !(await isStopOf(entranceId, workerId))) {
      return problem(c, 404, NO_SUCH_ENTRANCE);
    }
    return c.json(await listSurveys(page.data, entranceId, workerId));
  }
);

// a field worker records the survey of an entrance they visited: the field app's write
surveysApi.post(
  "/",
  describeRoute({
    requestBody: jsonBody(NewSurvey),
    responses: {
      201: json("The survey, with its id", Survey),
      400: problemJson("Not a valid survey, or no such entrance"),
      404: problemJson("No such entrance on your routes (a field worker)"),
    },
    summary: "Record a survey",
    tags: ["surveys"],
  }),
  async (c) => {
    const result = NewSurvey.safeParse(await c.req.json().catch(() => null));
    if (!result.success) {
      return problem(c, 400, "The survey is not valid", {
        errors: fieldErrors(result.error),
      });
    }
    // the object check: a field worker's survey is for a stop on one of their routes
    const user = c.get("user");
    const workerId = workerOf(user);
    if (workerId && !(await isStopOf(result.data.entranceId, workerId))) {
      return problem(c, 404, NO_SUCH_ENTRANCE);
    }
    // the actor check: a field worker records in their own name, whatever the body says
    const survey = workerId
      ? { ...result.data, surveyor: user.name }
      : result.data;
    try {
      return c.json(await createSurvey(survey), 201);
    } catch (error) {
      if (isForeignKeyError(error)) {
        return problem(c, 400, "The survey is not valid", {
          errors: { entranceId: [NO_SUCH_ENTRANCE] },
        });
      }
      throw error;
    }
  }
);
