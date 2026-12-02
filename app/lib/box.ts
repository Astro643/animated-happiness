import { Destination, NetworkPolicy, Rule, Sandbox } from "microsandbox"
import type { Sandbox as ModalSandbox } from "modal"

import {
  modalCreateSandbox,
  modalExec,
  modalFindRunning,
  modalSandboxEnabled,
  modalTerminate,
} from "./box-modal.ts"
import { addSandboxSeconds, sandboxSecondsToday } from "./db.ts"
import { SandboxGate } from "./sandbox-gate.ts"
import { kvDel, kvGet, kvSet } from "./store.ts"
import { intFromEnv, sandboxSecondsPerDay, type PlanKind } from "./tier.ts"

// An API key implies managed-cloud intent: without MSB_BACKEND the SDK would
// try to boot local microVMs, which don't exist on a hosted deploy.
if (process.env.MSB_API_KEY && !process.env.MSB_BACKEND) {
  process.env.MSB_BACKEND = "remote"
}

const STEP_TIMEOUT_MS = 120_000
const BOX_KEY = (runId: string) => `box:${runId}`
const BOX_NAME = (runId: string) => `run-${runId.slice(0, 8)}`

let warned = false

export interface BoxRunResult {
  ok: boolean
  output: string
}

interface RunBox {
  id: string
  name: string
  sandbox: Sandbox | ModalSandbox
  // True when this run had a sandbox earlier that was taken away, so files from earlier commands are gone.
  reset: boolean
}

const hadBox = new Set<string>()

// Free-plan boxes can only reach package registries and common code hosts. Each entry is a domain suffix,
// so subdomains (for example objects.githubusercontent.com) match too. Extra suffixes can be added without
// a deploy through FREE_BOX_ALLOWED_DOMAINS (comma-separated).
const FREE_EGRESS_SUFFIXES = [
  "npmjs.org",
  "npmjs.com",
  "nodejs.org",
  "github.com",
  "githubusercontent.com",
  "pypi.org",
  "pythonhosted.org",
  "debian.org",
  "ubuntu.com",
]

const extraEgress = (process.env.FREE_BOX_ALLOWED_DOMAINS ?? "")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean)

function restrictedNetworkPolicy(): NetworkPolicy {
  return {
    defaultEgress: "deny",
    defaultIngress: "allow",
    rules: [
      Rule.allowDns(),
      ...[...FREE_EGRESS_SUFFIXES, ...extraEgress].map((d) => Rule.allowEgress(Destination.domainSuffix(d))),
    ],
  }
}

interface BoxOptions {
  // Locks outbound traffic down to package registries and code hosts (Free plan).
  restrictEgress?: boolean
}

const clip = (s: string, max = 6000) => (s.length > max ? s.slice(0, max) + "…" : s)

// One persistent sandbox per run, used by the sandbox_exec tool. The sandbox
// name is stored in Postgres so a restarted process can re-attach to it. The
// box holds no secrets. The network policy is fixed when the box is first created.
async function getOrCreateBox(runId: string, opts?: BoxOptions): Promise<RunBox> {
  if (modalSandboxEnabled()) return getOrCreateModalBox(runId, opts)
  const name = BOX_NAME(runId)
  const stored = await kvGet<string>(BOX_KEY(runId))
  const lookup = stored ?? name
  try {
    const existing = await Sandbox.getRunning(lookup)
    hadBox.add(runId)
    return { id: existing.id, name: existing.name, sandbox: existing, reset: false }
  } catch {
    // Missing or stopped-unrecoverable: fall through to create/connect.
  }

  let builder = Sandbox.builder(name)
    .image(process.env.MSB_IMAGE ?? "node:22-bookworm")
    .cpus(1)
    .memory(1024)
    // The provider's Free plan only allows ephemeral sandboxes; they are removed when the VM stops.
    // MSB_EPHEMERAL=0 opts back into persistent sandboxes on plans that allow them.
    .ephemeral(process.env.MSB_EPHEMERAL !== "0")
    // Backstops so a crashed process cannot leak a running sandbox: the provider reaps it.
    .idleTimeoutSeconds(intFromEnv("MSB_IDLE_TIMEOUT_SECONDS", 300))
    .maxDurationSeconds(intFromEnv("MSB_MAX_DURATION_SECONDS", 900))
    .labels({ app: "controller", run: runId.slice(0, 8) })
  if (opts?.restrictEgress) builder = builder.network((n) => n.policy(restrictedNetworkPolicy()))

  const reset = hadBox.has(runId)
  const sandbox = await builder.connectOrCreate()
  hadBox.add(runId)
  await kvSet(BOX_KEY(runId), sandbox.name)
  return { id: sandbox.id, name: sandbox.name, sandbox, reset }
}

// Modal backend: same lifecycle as the microsandbox path, different provider.
// Modal creates sandboxes in ~0.1s and allows concurrency, so the stored name +
// fromName lookup covers both re-attach after restart and re-attach after the
// provider-side idle timeout reaped the box.
async function getOrCreateModalBox(runId: string, opts?: BoxOptions): Promise<RunBox> {
  const name = BOX_NAME(runId)
  const stored = await kvGet<string>(BOX_KEY(runId))
  const lookup = stored ?? name
  const existing = await modalFindRunning(lookup)
  if (existing) {
    hadBox.add(runId)
    return { id: existing.sandboxId, name: lookup, sandbox: existing, reset: false }
  }

  const reset = hadBox.has(runId)
  const sandbox = await modalCreateSandbox(name, {
    allowlist: opts?.restrictEgress
      ? [...FREE_EGRESS_SUFFIXES, ...extraEgress]
      : undefined,
    runTag: runId.slice(0, 8),
  })
  hadBox.add(runId)
  await kvSet(BOX_KEY(runId), name)
  return { id: sandbox.sandboxId, name, sandbox, reset }
}

async function runBoxCommand(box: RunBox, command: string, timeoutMs = STEP_TIMEOUT_MS): Promise<BoxRunResult> {
  try {
    if (modalSandboxEnabled()) {
      const out = await modalExec(box.sandbox as ModalSandbox, command, timeoutMs)
      return { ok: out.ok, output: clip(out.output || (out.ok ? "" : "Command failed.")) }
    }
    const out = await (box.sandbox as Sandbox).execWith("/bin/sh", (b) =>
      b.args(["-c", command]).timeoutMilliseconds(timeoutMs).stdinNull(),
    )
    const output = clip([out.stdout(), out.stderr()].filter(Boolean).join("\n") || (out.success ? "" : "Command failed."))
    return { ok: out.success, output }
  } catch (error) {
    return { ok: false, output: clip(String((error as Error)?.message ?? error), 2000) }
  }
}

async function deleteRunBox(runId: string) {
  const name = await kvGet<string>(BOX_KEY(runId))
  if (!name) return
  await kvDel(BOX_KEY(runId)).catch(() => {})
  if (modalSandboxEnabled()) {
    await modalTerminate(name)
    return
  }
  try {
    const sandbox = await Sandbox.get(name)
    await sandbox.stop().catch(() => {})
    await Sandbox.remove(name)
  } catch (error) {
    if (!warned) {
      warned = true
      console.error("[box] delete failed:", error)
    }
  }
}

// One sandbox at a time on the current provider plan (SANDBOX_SLOTS raises it), so runs take turns. See sandbox-gate.ts.
const sandboxGate = new SandboxGate({
  slots: intFromEnv("SANDBOX_SLOTS", 1),
  idleMs: intFromEnv("SANDBOX_IDLE_SECONDS", 30) * 1000,
  maxHoldMs: intFromEnv("SANDBOX_MAX_HOLD_SECONDS", 180) * 1000,
  maxWaitMs: intFromEnv("SANDBOX_MAX_WAIT_SECONDS", 150) * 1000,
  evict: (runId) => deleteRunBox(runId),
})

// Runs one shell command for a run: checks the person's daily sandbox time, waits for a turn, runs the command in
// the run's own sandbox, and charges the time it took. The operator's API key is not capped.
export async function execInRunBox(
  runId: string,
  userId: string,
  plan: PlanKind | "operator",
  command: string,
  timeoutMs: number,
): Promise<BoxRunResult> {
  if (plan !== "operator") {
    try {
      const cap = sandboxSecondsPerDay(plan)
      if ((await sandboxSecondsToday(userId)) >= cap) {
        return {
          ok: false,
          output: `Today's sandbox time is used up (${Math.round(cap / 60)} minutes on the ${plan} plan). It resets tomorrow. Continue without the shell, or give the user what you have.`,
        }
      }
    } catch (error) {
      console.error("[box] usage check failed:", error) // fail open: a database blip should not stop a task
    }
  }
  if (!(await sandboxGate.acquire(runId, userId))) {
    return {
      ok: false,
      output: "The shared sandbox is busy with other people's tasks right now. Try again shortly, or continue without running commands.",
    }
  }
  const started = Date.now()
  try {
    // Creating the VM and running the command can take minutes; the gate must
    // not treat that as idleness and evict the sandbox mid-command.
    sandboxGate.beginActivity(runId)
    let box: RunBox
    let result: BoxRunResult
    try {
      box = await getOrCreateBox(runId, { restrictEgress: plan === "free" })
      result = await runBoxCommand(box, command, timeoutMs)
    } finally {
      sandboxGate.endActivity(runId)
    }
    return box.reset
      ? { ...result, output: `[A fresh sandbox was started because the previous one was reclaimed; files from earlier commands are gone.]\n${result.output}` }
      : result
  } finally {
    sandboxGate.touch(runId)
    if (plan !== "operator") void addSandboxSeconds(userId, Math.max(1, Math.ceil((Date.now() - started) / 1000))).catch(() => {})
  }
}

// The run is over: free its slot and remove its sandbox.
export async function endRunBox(runId: string) {
  hadBox.delete(runId)
  await deleteRunBox(runId)
  sandboxGate.release(runId)
}

// Eagerly create the run's sandbox at run start so the first sandbox_exec (and
// any plan simulation) finds a warm box instead of paying create latency.
// Acquires the gate like a command would; the holder's normal idle timeout
// still applies, so a run that never touches the shell does not pin the slot.
export async function warmRunBox(
  runId: string,
  opts?: BoxOptions & { userId?: string },
) {
  try {
    if (!(await sandboxGate.acquire(runId, opts?.userId ?? runId))) return
    sandboxGate.beginActivity(runId)
    try {
      await getOrCreateBox(runId, opts)
    } finally {
      sandboxGate.endActivity(runId)
    }
    sandboxGate.touch(runId)
  } catch (error) {
    console.warn("[box] warm-up failed:", error)
  }
}
