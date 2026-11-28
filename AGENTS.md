# Controller — unified Remix app

Single Remix 3.3.0 app: marketing site + Console overlay + agent backend
(native Remix Request/Response routes under `app/actions/`).

## Commands

- `npm run dev` — dev server on :5173 (NODE_ENV=development)
- `npm start` — production server (`PORT` env, default 5173)
- `npm run typecheck` — `tsc --noEmit`

## Architecture

- Routes/actions: `app/routes.ts` + `app/actions/controller.tsx` (pages/forms)
  and `app/actions/server.tsx` (JSON API for the Console + bot, under `/api/controller/agent/*`,
  plus `/api/public/status`, and `/api/controller/chat` for Console chat).
- Pages: `app/pages/*`; client entries: `app/ui/*` (`console.tsx` overlay).
  Remix 3.3 navigation events (`rmx:navigation`, `event.finished`): `submit-button.tsx` shows pending UI on every form's
  submit button, and `nav-progress.tsx` (mounted in `Layout`) shows a top progress bar for any link, form or Back/Forward
  navigation. Both degrade to plain buttons/no bar without scripts.
  Frames (`<Frame>`, Remix 3.3): the footer's system status is a lazy, named frame (`/frames/status`, memoized 60s because
  each DB probe is billed); the dashboard's "Recent runs" is a named frame (`/frames/runs`) that the Console reloads
  through `handle.frames.get("recent-runs")?.reload()` when a run starts or changes, that a GET form refreshes with
  `data-rmx-target`/`data-rmx-src`, and that `refresh-frame.tsx` follows via its `reloadStart` event. `doc-spy.tsx` keeps
  the docs `#section` in the URL with `updateUrl()`. `app/actions/public/entry.ts` passes `run()` a `resolveFrame` built on
  `defaultResolveFrame`: Back/Forward to public pages reads the HTTP cache (`force-cache`, which is what lets Safari restore
  the scroll position) and page navigations cross-fade with a view transition. Only the pages in `PUBLIC_PAGES` may be
  replayed from cache; anything that depends on the signed-in user must not be added there.
  Console opens via `[data-open-console]` links or ⌘K;
  `/dashboard` requires a session with `user.plan` and auto-opens it.
- Auth: Better Auth (`app/lib/auth.ts`) — email+password, Postgres via the shared `pg`
  Pool (`pool` in `app/lib/db.ts`), `dash()` infra plugin for analytics. Email verification is sent after
  plan selection (Maileroo, `app/lib/mail.ts`) and enforced on dashboard + API.
  `MAILEROO_API_KEY`/`MAILEROO_FROM` are required: `server.ts` calls `assertMailConfigured()` and crashes at startup without them; `/forgot` + `/reset-password`
  handle password resets via emailed links. Signup is rate-limited to 3/IP/24h
  (`signup_attempts` table; only an HMAC of the IP is stored and rows are purged after 24h). Login/signup/plan/verify/forgot are native form
  posts parsed with `remix/data-schema/experimental/form` (`app/lib/forms.ts`, the only file that touches that
  experimental export; failures restore the typed email but never a password); handler mounted at `/api/auth/*` in `server.ts`.
- Tiers (`app/lib/tier.ts`): trial = full access for 30 days (`trialEndsAt`,
  latched `trialUsed` — once per account), free = core toolsets incl.
  `sandbox_exec` (30s cap, egress limited to registries/code hosts via
  `FREE_BOX_ALLOWED_DOMAINS` + built-ins), but no `sandbox_browse` (checked at preview and again before each tool runs in
  `runner.ts`), `FREE_RUNS_PER_DAY` cap (default 10). `/plan` allows
  switching anytime; `expireTrials()` (hourly, in `purge`) nulls expired trial
  plans so users re-choose — trial shows grayed out after use.
- Agent pipeline (in-process, durable via Postgres): `app/lib/runner.ts`
  executes agent runs (multi-turn tool loop from `app/lib/agent.ts` +
  `app/lib/agent-tools.ts`, max 12 steps). Runs live in the `runs` table;
  state/steps/pending approvals persist in `state`/`approval` jsonb, so
  `resumeRuns()` at boot continues interrupted work (leftover `plan`-kind runs from
  the retired shell-plan path are closed as failed). Destructive Discord tools and
  non-GET `http_request` calls pause for approval (`awaiting_approval` +
  `approval_token`).
- Storage: Prisma Postgres via `remix/data-table` (`createPostgresDatabase(pool)`, table definitions in
  `app/data/tables.ts`) on one `pg` Pool shared with Better Auth and sized by `DB_POOL_MAX`; the pooled host is PgBouncer
  in transaction mode. Raw `sql` stays where the builder does not reach (`now()` arithmetic, `ON CONFLICT`, `DELETE ...
  RETURNING`, DDL). `db.migrate()` is not used on purpose: its runner takes a session-level advisory lock, which
  transaction pooling cannot keep on one backend, so `initDb` is idempotent DDL. Better Auth's tables are queried with
  raw SQL (reserved word `"user"`, camelCase columns) — `app/lib/db.ts`
  (`runs`, Better Auth tables, `goal_kv`, `signup_attempts`) and
  `app/lib/store.ts` (kv). `purgeStale()` runs hourly + at boot: expired
  sessions/verification rows and finished runs older than 30 days.
- Execution: microsandbox microVM per run (`app/lib/box.ts`, managed cloud via
  `MSB_API_KEY`+`MSB_BACKEND=remote`); sandbox name persisted in `goal_kv` for
  crash resume. Sandboxes are ephemeral by default (`MSB_EPHEMERAL`, required on
  the provider's Free plan) with `MSB_IDLE_TIMEOUT_SECONDS`/`MSB_MAX_DURATION_SECONDS`
  provider-side backstops. `sandbox_browse` uses steel.dev sessions (`STEEL_API_KEY`,
  high-level commands API — no Playwright needed); `sandbox_exec` runs shell
  commands in the same microVM (all plans; Free boxes are created with a deny-by-default egress policy). The box holds no secrets.
- Bot-facing JSON API also accepts `Authorization: Bearer $AGENT_API_KEY`.

## Env vars (see .env.example)

`DATABASE_URL` (Prisma Postgres pooled string), `DB_POOL_MAX` (optional), `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `BETTER_AUTH_API_KEY` (optional, infra dashboard), `MAILEROO_API_KEY`, `MAILEROO_FROM`, `MSB_API_KEY`, `MSB_BACKEND`, `MSB_IMAGE` (optional), `STEEL_API_KEY`,
`GEMINI_API_KEY` (or `GEMINI_API_KEYS`/`GEMINI_API_KEY_1..4`), `DISCORD_TOKEN`,
`DISCORD_APP_ID`, `DISCORD_APP_PUBLIC_KEY`, optional `DISCORD_GUILD_ID` (bearer API key only), optional `AGENT_API_KEY`, `MODEL_*`, `PORT`, `NODE_ENV`.

Deploy: `render.yaml` (Render web service, `npm ci` / `npm start`; health check is `/healthz`, which does
not query the database because Prisma Postgres bills per query).

## Discord server linking (per user)
- Users link their own server: run `/link` in it (needs Manage Server; the command is registered at boot) → the bot
  replies privately with a 6-letter code (e.g. `DGF-GFJ`, 10 min, single use) → the user enters it in Console → Task.
- `POST /api/discord/interactions` verifies Discord's Ed25519 signature (`DISCORD_APP_PUBLIC_KEY`); set it as the
  Interactions Endpoint URL in the Developer Portal. Code: `app/lib/discord.ts`; tables: `discord_link_codes`,
  `discord_connections` (one server per account, one account per server).
- Discord tools get their guild from the run owner's connection (`guildForUser` in `runner.ts`), looked up before every
  Discord call. `DISCORD_GUILD_ID` is only the fallback for the operator bearer key.
- Console has two modes: Chat (`/api/controller/chat`; when it proposes a task the plan card appears inline in the chat
  with Run/Cancel) and Task (task history, approvals, and the same plan card for tasks typed there). Tasks do NOT require
  a linked server — the connect card is shown inside Task as a section when Discord isn't linked, and the plan prompt
  tells the model to avoid discord_* tools until one is (`discordConnected` in `agentPreview`).

## Security notes
- Approval cards are built by `describeCall()` from the real tool + arguments, never from the model's `label`.
- Always approved by a person: destructive Discord tools, role add/remove, and every `http_request` (a GET can exfiltrate).
- `http_request` resolves DNS and re-checks every redirect hop against private ranges; `discord_send_message` sends
  `allowed_mentions: {parse: []}`.
- Rate limits use `clientIp()` (`app/lib/net.ts`), never the first `X-Forwarded-For` entry. JSON bodies are capped
  (`readLimitedText`). State-changing `/api/controller/*` calls must be same-origin (router.ts).

## Tests
- `npm test` runs `remix test --type server` over `tests/**/*.test.ts` (`remix/test` + `remix/assert`), then Node's built-in runner over
  `tests/**/*.node-test.ts`: those five files lean on `node:test`'s global `mock` and fake timers and have not been ported. No database, no network.
  CI (`.github/workflows/ci.yml`) runs `typecheck` and `test` on every push.
- They cover the security-critical pure logic: approval rules and approval-card text, Discord tool → API request
  building (and that IDs can't alter the path), private-address blocking, Discord signature checks and the `/link`
  command, link codes, client-IP/rate-limit/body-size/Origin helpers, email escaping, plan expiry, model-name check.
- Keep that logic free of database/SDK imports (see `app/lib/tool-rules.ts`, `net.ts`, `discord.ts`) so it stays testable;
  pass the database in (`LinkCodeStore`) instead of importing it.

## Models
- `MODELS.decision` (gemini-decision-1) only *chooses* (next tool or `final`); it never writes. Its fallback chain is
  `DECISION_FALLBACK_MODELS` (gemini-3.5-flash-lite → gemini-flash-lite-latest) via `askModel` (`decide.ts`) — never the
  agent chain. `MODELS.agent` writes each step and the plan; its chain is the primary model → `FALLBACK_MODELS`
  (gemini-3.8-flash → gemini-3.5-flash-lite → gemini-3.1-flash-lite). If every decision model is down or answers with
  anything but an option, the agent model decides for itself. Startup logs any configured model your key cannot see
  (`verifyModels`).

## Shared sandbox and usage caps
- The provider allows one sandbox at a time (`SANDBOX_SLOTS`), so runs take turns (`sandbox-gate.ts`): each run keeps its
  *own* sandbox (own network policy, nothing shared between people), holds the slot while using the shell, gives it up after
  `SANDBOX_IDLE_SECONDS` idle or `SANDBOX_MAX_HOLD_SECONDS` when others wait, and waits at most `SANDBOX_MAX_WAIT_SECONDS`.
  Waiting runs are served fairly per person. A reclaimed sandbox loses its files; the tool says so.
- The gate lives in this process's memory: run a single instance (or move the gate into Postgres before scaling out).
- Caps (tier.ts, env-tunable): runs/day `FREE_RUNS_PER_DAY`=10, `TRIAL_RUNS_PER_DAY`=100; shell minutes/day
  `FREE_SANDBOX_MINUTES_PER_DAY`=10, `TRIAL_SANDBOX_MINUTES_PER_DAY`=30. The operator bearer key is uncapped.
- Browser sessions bill per minute, so `sandbox_browse` sessions go through the same kind of gate
  (`steelGate` in `agent-tools.ts`): `STEEL_SLOTS`=2 concurrent, idle release after `STEEL_IDLE_SECONDS`=60
  (which also releases the Steel session), `STEEL_MAX_HOLD_SECONDS`=300, `STEEL_MAX_WAIT_SECONDS`=90.
