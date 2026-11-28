import { createHmac } from "node:crypto"
import postgres from "postgres"
import { TRIAL_DAYS } from "./tier.ts"

// Prisma Postgres' pooled connection (pooled.db.prisma.io) is PgBouncer in transaction mode, so session state
// such as prepared statements does not carry over between queries: prepare is off. The pooled plan limit is
// small on the Free tier (10 connections), shared by this client and Better Auth's pg Pool, so each defaults
// to 4. Raise DB_POOL_MAX on a bigger plan.
export const DB_POOL_MAX = Math.floor(Number(process.env.DB_POOL_MAX)) > 0 ? Math.floor(Number(process.env.DB_POOL_MAX)) : 4

export const sql = postgres(process.env.DATABASE_URL!, { max: DB_POOL_MAX, idle_timeout: 20, prepare: false })

export async function initDb() {
  await sql`
    CREATE TABLE IF NOT EXISTS runs (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      kind text NOT NULL DEFAULT 'agent',
      prompt text NOT NULL,
      plan jsonb,
      state jsonb,
      status text NOT NULL DEFAULT 'processing',
      result jsonb,
      approval jsonb,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `
  await sql`CREATE INDEX IF NOT EXISTS runs_user_status ON runs (user_id, status)`
  // Covers databases where runs was created before the approval column existed.
  await sql`ALTER TABLE runs ADD COLUMN IF NOT EXISTS approval jsonb`
  await sql`
    CREATE TABLE IF NOT EXISTS "user" (
      id text PRIMARY KEY,
      name text NOT NULL,
      email text NOT NULL UNIQUE,
      "emailVerified" boolean NOT NULL DEFAULT false,
      image text,
      plan text,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )
  `
  // Covers databases where "user" was created before the plan column existed.
  await sql`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS plan text`
  // Plan tiering: trialUsed latches after one trial; trialEndsAt drives expiry.
  await sql`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "trialUsed" boolean NOT NULL DEFAULT false`
  await sql`ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "trialEndsAt" timestamptz`
  await sql`
    CREATE TABLE IF NOT EXISTS "session" (
      id text PRIMARY KEY,
      "expiresAt" timestamptz NOT NULL,
      token text NOT NULL UNIQUE,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      "ipAddress" text,
      "userAgent" text,
      "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
    )
  `
  await sql`
    CREATE TABLE IF NOT EXISTS "account" (
      id text PRIMARY KEY,
      "accountId" text NOT NULL,
      "providerId" text NOT NULL,
      "userId" text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      "accessToken" text,
      "refreshToken" text,
      "idToken" text,
      "accessTokenExpiresAt" timestamptz,
      "refreshTokenExpiresAt" timestamptz,
      scope text,
      password text,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )
  `
  await sql`
    CREATE TABLE IF NOT EXISTS goal_kv (
      key text PRIMARY KEY,
      value jsonb NOT NULL,
      expires_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `
  await sql`
    CREATE TABLE IF NOT EXISTS "verification" (
      id text PRIMARY KEY,
      identifier text NOT NULL,
      value text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )
  `
  // Signup rate limiting: one row per successful account creation, keyed by IP.
  await sql`
    CREATE TABLE IF NOT EXISTS signup_attempts (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      ip text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `
  await sql`CREATE INDEX IF NOT EXISTS signup_attempts_ip_time ON signup_attempts (ip, created_at)`
  // Discord server linking: the bot's /link command stores a short-lived code; entering it in the Console
  // turns it into a connection between one account and one server.
  await sql`
    CREATE TABLE IF NOT EXISTS discord_link_codes (
      code text PRIMARY KEY,
      guild_id text NOT NULL,
      discord_user_id text NOT NULL,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `
  await sql`
    CREATE TABLE IF NOT EXISTS sandbox_usage (
      user_id text NOT NULL,
      day date NOT NULL DEFAULT current_date,
      seconds integer NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    )
  `
  await sql`
    CREATE TABLE IF NOT EXISTS discord_connections (
      user_id text PRIMARY KEY,
      guild_id text NOT NULL UNIQUE,
      guild_name text,
      linked_by text,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `
}

const SIGNUP_IP_LIMIT = 3

// Only a keyed hash of the IP is stored, never the address itself.
const ipKey = (ip: string) =>
  createHmac("sha256", process.env.BETTER_AUTH_SECRET ?? "dev-only-insecure-secret-do-not-use-in-prod")
    .update(ip)
    .digest("hex")

export async function signupIpAllowed(ip: string) {
  const rows = await sql`
    SELECT count(*)::int AS n FROM signup_attempts
    WHERE ip = ${ipKey(ip)} AND created_at > now() - interval '24 hours'
  `
  return ((rows[0] as { n: number } | undefined)?.n ?? 0) < SIGNUP_IP_LIMIT
}

export async function recordSignupIp(ip: string) {
  await sql`INSERT INTO signup_attempts (ip) VALUES (${ipKey(ip)})`
}

export async function getPlanInfo(id: string) {
  const rows = await sql`SELECT plan, "trialEndsAt" FROM "user" WHERE id = ${id}`
  return (rows[0] as { plan: string | null; trialEndsAt: string | Date | null } | undefined) ?? null
}

// Sets the user's plan. Claiming trial latches trialUsed and starts the 30-day
// clock; free clears the trial clock. Returns false when trial was already used.
export async function setUserPlan(userId: string, plan: "trial" | "free") {
  if (plan === "trial") {
    const rows = await sql`
      UPDATE "user"
      SET plan = 'trial', "trialUsed" = true, "trialEndsAt" = now() + make_interval(days => ${TRIAL_DAYS}), "updatedAt" = now()
      WHERE id = ${userId} AND "trialUsed" = false
      RETURNING id
    `
    return rows.length > 0
  }
  await sql`
    UPDATE "user" SET plan = 'free', "trialEndsAt" = NULL, "updatedAt" = now() WHERE id = ${userId}
  `
  return true
}

// Hourly sweep: expired trials lose their plan and must choose again
// (trial stays grayed out via trialUsed).
export async function expireTrials() {
  await sql`
    UPDATE "user" SET plan = NULL, "updatedAt" = now()
    WHERE plan = 'trial' AND "trialEndsAt" IS NOT NULL AND "trialEndsAt" < now()
  `
}

export async function countRecentRuns(userId: string) {
  const rows = await sql`
    SELECT count(*)::int AS n FROM runs
    WHERE user_id = ${userId} AND created_at > now() - interval '24 hours'
  `
  return (rows[0] as { n: number } | undefined)?.n ?? 0
}

/**
 * Deletes data that has outlived its purpose: expired sessions and verification rows, signup-limiter rows older than 24 hours, and finished runs older than 30 days (the retention the privacy policy states).
 * Runs that are still processing or awaiting approval are never touched.
 */
export async function purgeStale() {
  await sql`DELETE FROM "session" WHERE "expiresAt" < now()`
  await sql`DELETE FROM "verification" WHERE "expiresAt" < now()`
  await sql`DELETE FROM signup_attempts WHERE created_at < now() - interval '24 hours'`
  await sql`DELETE FROM discord_link_codes WHERE expires_at < now()`
  await sql`DELETE FROM sandbox_usage WHERE day < current_date - 7`
  await sql`
    DELETE FROM runs
    WHERE status NOT IN ('processing', 'awaiting_approval')
      AND updated_at < now() - interval '30 days'
  `
}

export interface RunRow {
  id: string
  user_id: string
  kind: string
  prompt: string
  plan: unknown
  state: unknown
  status: string
  result: unknown
  approval: unknown
  created_at?: string
  updated_at?: string
}

export async function createRun(id: string, userId: string, kind: string, prompt: string, plan: unknown) {
  await sql`
    INSERT INTO runs (id, user_id, kind, prompt, plan)
    VALUES (${id}, ${userId}, ${kind}, ${prompt}, ${plan === null || plan === undefined ? null : JSON.stringify(plan)}::jsonb)
  `
}

export async function getRun(id: string) {
  const rows = await sql`SELECT * FROM runs WHERE id = ${id}`
  return (rows[0] as RunRow | undefined) ?? null
}

export async function getRunStatus(id: string) {
  const rows = await sql`SELECT status FROM runs WHERE id = ${id}`
  return (rows[0] as { status: string } | undefined)?.status ?? null
}

export async function listResumableRuns() {
  const rows = await sql`
    SELECT * FROM runs WHERE status IN ('processing', 'awaiting_approval')
  `
  return rows as unknown as RunRow[]
}

export async function saveRunState(id: string, state: unknown) {
  await sql`UPDATE runs SET state = ${JSON.stringify(state)}::jsonb, updated_at = now() WHERE id = ${id}`
}

export async function setRunStatus(id: string, status: string, result?: unknown) {
  if (result === undefined) {
    await sql`UPDATE runs SET status = ${status}, updated_at = now() WHERE id = ${id}`
  } else {
    await sql`
      UPDATE runs SET status = ${status}, result = ${JSON.stringify(result)}::jsonb, updated_at = now()
      WHERE id = ${id}
    `
  }
}

export async function setRunApproval(id: string, approval: unknown) {
  await sql`
    UPDATE runs SET approval = ${approval === null || approval === undefined ? null : JSON.stringify(approval)}::jsonb, updated_at = now()
    WHERE id = ${id}
  `
}

export async function requestRunCancel(id: string) {
  const rows = await sql`
    UPDATE runs SET status = 'cancelled', updated_at = now()
    WHERE id = ${id} AND status IN ('processing', 'awaiting_approval')
    RETURNING id
  `
  return rows.length > 0
}

// ---- Discord server linking -------------------------------------------------------------------------------

// The id runs started with the operator's bearer API key are stored under.
export const OPERATOR_USER_ID = "agent-api"

export interface DiscordConnection {
  user_id: string
  guild_id: string
  guild_name: string | null
}

export async function deleteLinkCodesFor(guildId: string, discordUserId: string) {
  await sql`DELETE FROM discord_link_codes WHERE guild_id = ${guildId} AND discord_user_id = ${discordUserId}`
}

// Returns false when the code already exists, so the caller can draw another one.
export async function insertLinkCode(code: string, guildId: string, discordUserId: string, ttlMinutes: number) {
  const rows = await sql`
    INSERT INTO discord_link_codes (code, guild_id, discord_user_id, expires_at)
    VALUES (${code}, ${guildId}, ${discordUserId}, now() + make_interval(mins => ${ttlMinutes}))
    ON CONFLICT (code) DO NOTHING
    RETURNING code
  `
  return rows.length > 0
}

export async function peekLinkCode(code: string) {
  const rows = await sql`
    SELECT guild_id, discord_user_id FROM discord_link_codes WHERE code = ${code} AND expires_at > now()
  `
  return (rows[0] as { guild_id: string; discord_user_id: string } | undefined) ?? null
}

// Single use: the row is deleted as it is read, so two requests can never both redeem one code.
export async function consumeLinkCode(code: string) {
  const rows = await sql`
    DELETE FROM discord_link_codes WHERE code = ${code} AND expires_at > now() RETURNING guild_id, discord_user_id
  `
  return (rows[0] as { guild_id: string; discord_user_id: string } | undefined) ?? null
}

// One server per account, one account per server. Linking a server that another account held moves it: running
// /link there needs Manage Server, which is the proof of ownership.
export async function saveDiscordConnection(userId: string, guildId: string, guildName: string, linkedBy: string) {
  await sql`DELETE FROM discord_connections WHERE guild_id = ${guildId} OR user_id = ${userId}`
  await sql`
    INSERT INTO discord_connections (user_id, guild_id, guild_name, linked_by)
    VALUES (${userId}, ${guildId}, ${guildName}, ${linkedBy})
  `
}

export async function getDiscordConnection(userId: string) {
  const rows = await sql`SELECT user_id, guild_id, guild_name FROM discord_connections WHERE user_id = ${userId}`
  return (rows[0] as DiscordConnection | undefined) ?? null
}

export async function deleteDiscordConnection(userId: string) {
  await sql`DELETE FROM discord_connections WHERE user_id = ${userId}`
}

// The server a user's runs may act on: the one they linked, or the operator's own for the bearer API key.
export async function discordLinkFor(userId: string): Promise<{ guild_id: string; guild_name: string | null } | null> {
  if (userId === OPERATOR_USER_ID) {
    const guildId = process.env.DISCORD_GUILD_ID
    return guildId ? { guild_id: guildId, guild_name: null } : null
  }
  return getDiscordConnection(userId)
}

// ---- Shared-sandbox usage (per person, per day) ----------------------------------------------------------------

export async function sandboxSecondsToday(userId: string) {
  const rows = await sql`SELECT seconds FROM sandbox_usage WHERE user_id = ${userId} AND day = current_date`
  return (rows[0] as { seconds: number } | undefined)?.seconds ?? 0
}

export async function addSandboxSeconds(userId: string, seconds: number) {
  await sql`
    INSERT INTO sandbox_usage (user_id, day, seconds) VALUES (${userId}, current_date, ${Math.max(0, Math.floor(seconds))})
    ON CONFLICT (user_id, day) DO UPDATE SET seconds = sandbox_usage.seconds + EXCLUDED.seconds
  `
}
