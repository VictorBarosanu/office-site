// apps/server/src/auth.ts — Better Auth: the sign-in, the session row and the cookie, by the library
// It reads BETTER_AUTH_SECRET (signs the cookie) and BETTER_AUTH_URL (its own address) from .env
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { account, session, users, verification } from "./db/schema";
import { sendMail } from "./mail";

// the web app: where Better Auth's links send people
export const WEB = "http://localhost:5173";
// every origin whose pages may call the API with the session cookie: one list, read by
// cors (index.tsx) and by Better Auth (trustedOrigins below); add the production site here
export const ORIGINS = [WEB];

export const auth = betterAuth({
  account: {
    // a GitHub sign-in joins the user with the same verified email (both sides verified)
    accountLinking: { enabled: true },
  },
  advanced: {
    // the session cookie, said out loud (Better Auth's defaults until now):
    // httpOnly: no script on the page can read it, so an XSS cannot steal the session;
    // sameSite lax: another site's form or fetch never carries it, but a link does (the
    // GitHub callback must carry Better Auth's state cookie back: strict would refuse it);
    // secure: only over HTTPS, in production (localhost is plain http)
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: "lax",
      secure: Bun.env.NODE_ENV === "production",
    },
    // Better Auth turns its Origin check off under bun test (NODE_ENV=test): on, so the
    // tests prove what the app does
    disableOriginCheck: false,
  },
  // our own tables, under Better Auth's names: its "user" is our users
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: { account, session, user: users, verification },
  }),
  emailAndPassword: {
    // still no open sign-up: the seed and an admin add people (week 7)
    disableSignUp: true,
    enabled: true,
    // the link came to this inbox, so setting the password proves the address too
    onPasswordReset: async ({ user }) => {
      await db
        .update(users)
        .set({ emailVerified: true })
        .where(eq(users.id, user.id));
    },
    // week 7's hashes keep working: Bun.password (argon2id), not Better Auth's scrypt
    password: {
      hash: (password) => Bun.password.hash(password),
      verify: ({ hash, password }) => Bun.password.verify(password, hash),
    },
    // no session until the person has opened the link we mailed them
    requireEmailVerification: true,
    // the invitation (POST /api/users) is a reset link for a password never set
    sendResetPassword: ({ url, user }) => {
      sendMail({
        subject: "Set your password for the office",
        text: `Hello ${user.name},\n\nYou have an account at the office. Open this link to set your password:\n${url}\n\nThe link works once, for an hour.`,
        to: user.email,
      });
      return Promise.resolve();
    },
  },
  emailVerification: {
    // after the link: signed in, and sent on to the app
    autoSignInAfterVerification: true,
    // an unverified user's sign-in mails the link (the seeded users, at their first sign-in)
    sendOnSignIn: true,
    // not awaited: a slow mail server must not slow the sign-in down (sendMail never throws)
    sendVerificationEmail: ({ url, user }) => {
      sendMail({
        subject: "Verify your email for the office",
        text: `Hello ${user.name},\n\nOpen this link to verify your email address:\n${url}\n\nIf you did not try to sign in, ignore this mail.`,
        to: user.email,
      });
      return Promise.resolve();
    },
  },
  socialProviders: {
    // your own OAuth app on GitHub; its callback: BETTER_AUTH_URL/api/auth/callback/github
    github: {
      clientId: Bun.env.GITHUB_CLIENT_ID ?? "",
      clientSecret: Bun.env.GITHUB_CLIENT_SECRET ?? "",
      // still no open sign-up, and it takes both: disableImplicitSignUp refuses a stranger
      // when the button asks only to sign in; disableSignUp refuses one even when the
      // request says requestSignUp: true. GitHub never creates a user, it only signs one in
      disableImplicitSignUp: true,
      disableSignUp: true,
    },
  },
  // a POST that carries the cookie (or a sign-in) from any other Origin: 403
  trustedOrigins: ORIGINS,
  user: {
    additionalFields: {
      // the contract's Role; input: false, so nobody can send their own
      role: { input: false, type: ["admin", "field"] },
    },
  },
});
