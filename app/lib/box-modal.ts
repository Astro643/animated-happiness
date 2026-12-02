import { ModalClient, type Sandbox as ModalSandbox } from "modal"

import { intFromEnv } from "./tier.ts"

// Thin wrapper over the Modal JS SDK for per-run sandboxes. All policy (usage
// caps, the fairness gate, egress decisions, the stored sandbox name) stays in
// box.ts; this file only talks to Modal. Enabled with SANDBOX_PROVIDER=modal.

export const modalSandboxEnabled = () => process.env.SANDBOX_PROVIDER === "modal"

const APP_NAME = () => process.env.MODAL_SANDBOX_APP ?? "controller-sandboxes"

let clientPromise: Promise<ModalClient> | null = null
const modalClient = () =>
  (clientPromise ??= Promise.resolve().then(() => new ModalClient()))

async function modalApp() {
  const client = await modalClient()
  return client.apps.fromName(APP_NAME(), { createIfMissing: true })
}

// A still-running sandbox with this name, or null when it is gone (idle/timeout
// reaped it, or the run never had one).
export async function modalFindRunning(name: string): Promise<ModalSandbox | null> {
  try {
    const client = await modalClient()
    return await client.sandboxes.fromName(APP_NAME(), name)
  } catch {
    return null
  }
}

export async function modalCreateSandbox(
  name: string,
  opts?: { allowlist?: string[]; runTag?: string },
): Promise<ModalSandbox> {
  const client = await modalClient()
  const app = await modalApp()
  const image = client.images.fromRegistry(
    process.env.MODAL_SANDBOX_IMAGE ?? "node:22-bookworm",
  )
  // Modal matches exact hosts or `*.domain` wildcards; emit both so bare domains
  // and their subdomains are covered, mirroring the microsandbox suffix rules.
  const allowlist = opts?.allowlist?.length
    ? opts.allowlist.flatMap((d) => [d, `*.${d}`])
    : undefined
  return client.sandboxes.create(app, image, {
    name,
    cpu: 1,
    memoryMiB: 1024,
    timeoutMs: intFromEnv("MODAL_BOX_TIMEOUT_MS", 900_000),
    idleTimeoutMs: intFromEnv("MODAL_BOX_IDLE_MS", 300_000),
    outboundDomainAllowlist: allowlist,
    tags: { app: "controller", run: opts?.runTag ?? "" },
  })
}

export async function modalExec(
  sandbox: ModalSandbox,
  command: string,
  timeoutMs: number,
): Promise<{ ok: boolean; output: string }> {
  const proc = await sandbox.exec(["/bin/sh", "-c", command], {
    timeoutMs,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    proc.stdout.readText().catch(() => ""),
    proc.stderr.readText().catch(() => ""),
    proc.wait().catch(() => -1),
  ])
  return {
    ok: code === 0,
    output: [stdout, stderr].filter(Boolean).join("\n"),
  }
}

export async function modalTerminate(name: string) {
  const found = await modalFindRunning(name)
  if (found) await found.terminate().catch(() => {})
}
