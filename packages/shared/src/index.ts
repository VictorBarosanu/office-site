// packages/shared/src/index.ts — what only the office has: the forms' input, the surveys
import {
  Building,
  EntranceFields,
  FreeText,
  Id,
  Route,
  RouteStop,
  User,
} from "field-app-contract/contract";
import { z } from "zod";

// what the office sends to create a building; the server adds id and timestamps
export const NewBuilding = Building.pick({ label: true }).extend({
  comment: FreeText.nullable().default(null),
});
export type NewBuilding = z.infer<typeof NewBuilding>;

// the office places an entrance; the field app surveys it later
export const NewEntrance = EntranceFields.pick({
  buildingId: true,
  entranceName: true,
  lat: true,
  lng: true,
  number: true,
  street: true,
});
export type NewEntrance = z.infer<typeof NewEntrance>;

// an assignment: the office gives a field worker a day's entrances, in order;
// the server adds the admin (there is no sign-in yet), the ids and the stops.
// The contract's Route rules, with messages a person can act on.
export const NewRoute = Route.pick({ date: true, name: true, workerId: true })
  .extend({
    date: z.iso.date("Pick a day"),
    entranceIds: z.array(Id).min(1, "Pick at least one entrance"),
    name: z.string().trim().min(1, "Name the assignment").max(100),
    workerId: z.uuid("Pick a field worker"),
  })
  .refine((r) => new Set(r.entranceIds).size === r.entranceIds.length, {
    message: "An entrance is in the list twice",
    path: ["entranceIds"],
  });
export type NewRoute = z.infer<typeof NewRoute>;

// a route as the API sends it: the row and its stops, in order
export const RouteWithStops = Route.extend({ stops: z.array(RouteStop) });

// not in the contract: the office's own visits, in the office's own table
export const NewSurvey = z.object({
  entranceId: Id,
  notes: z.string().trim().nullable().default(null),
  surveyedOn: z.iso.date("Surveyed on must be a date: 2026-10-28"),
  surveyor: z.string().trim().min(1, "Surveyor is required"),
});
export type NewSurvey = z.infer<typeof NewSurvey>;
export const Survey = NewSurvey.extend({ id: Id });
export type Survey = z.infer<typeof Survey>;

// week 10: one chat message on a route. The id counts up: "after 41" is everything newer
export const Message = z.object({
  authorId: Id,
  authorName: z.string(),
  body: z.string(),
  createdAt: z.string(),
  id: z.number().int(),
  routeId: Id,
});
export type Message = z.infer<typeof Message>;

// ?after=41: the messages after that id, oldest first (what a reconnect missed);
// without it, the latest page. At most the id column's largest (Postgres integer), so a bigger
// number is this 400, not the database's "out of range" 500
export const MessagesQuery = z.object({
  after: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
});

// week 10, the chat's socket: what a browser sends, checked as any request body is:
// a message, or "I am typing" (step 6), which is never saved
export const ChatIn = z.discriminatedUnion("type", [
  z.object({
    body: z.string().trim().min(1).max(2000),
    type: z.literal("message"),
  }),
  z.object({ type: z.literal("typing") }),
]);
export type ChatIn = z.infer<typeof ChatIn>;

// who is in a room: enough to show a name
export interface ChatUser {
  id: string;
  name: string;
}

// and what the server sends to the room: a saved message, who is typing, who is online now;
// and to the sender alone, what was wrong
export type ChatOut =
  | { message: Message; type: "message" }
  | { type: "typing"; user: ChatUser }
  | { type: "online"; users: ChatUser[] }
  | { detail: string; type: "error" };

// one page of history: the server answers at most this many at a time
export const HISTORY = 100;

// two lists of messages as one, by id, oldest first: a fetch and the socket may both bring one
export const mergeMessages = (a: Message[], b: Message[]) =>
  [...new Map([...a, ...b].map((m) => [m.id, m])).values()].sort(
    (x, y) => x.id - y.id
  );

// everything after an id, asking again while a page comes back full (a long absence is more
// than one page); without an id, the latest page. get(after) asks the server for one page
export async function catchUp(
  get: (after?: number) => Promise<Message[]>,
  after?: number
): Promise<Message[]> {
  const page = await get(after);
  const last = page.at(-1)?.id;
  if (after === undefined || last === undefined || page.length < HISTORY) {
    return page;
  }
  return [...page, ...(await catchUp(get, last))];
}

// an admin adds a user: the contract's fields; no password, the user sets their own
// from the invitation mail
export const NewUser = User.pick({
  email: true,
  name: true,
  role: true,
}).extend({
  // lowercase, like the emails sign-in looks for
  email: z.string().trim().toLowerCase().pipe(z.email("Type an email")),
});
export type NewUser = z.infer<typeof NewUser>;

// what the sign-in form sends
export const SignIn = z.object({
  // trimmed and lowercased first: "Irina.Matei@Example.com " is the same address
  email: z.string().trim().toLowerCase().pipe(z.email("Type your email")),
  password: z.string().min(1, "Type your password"),
});
export type SignIn = z.infer<typeof SignIn>;

// ?limit=10&offset=40: the query string's text, as numbers, with the defaults
export const PageQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  offset: z.coerce.number().int().min(0).default(0),
});
export type PageQuery = z.infer<typeof PageQuery>;

// every list the API answers with: one page of items, and how many there are
export const pageOf = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    limit: z.number().int(),
    offset: z.number().int(),
    total: z.number().int(),
  });
export interface Page<T> {
  items: T[];
  limit: number;
  offset: number;
  total: number;
}

// every 4xx and 5xx (RFC 9457 problem details); errors only on a 400
export const Problem = z.object({
  detail: z.string(),
  errors: z.record(z.string(), z.array(z.string())).optional(),
  instance: z.string(),
  status: z.number().int(),
  title: z.string(),
  type: z.string(),
});
export type Problem = z.infer<typeof Problem>;

// { street?: string[], lat?: string[], … } — the shape both sides show
export function fieldErrors(error: z.ZodError) {
  return z.flattenError(error).fieldErrors;
}
