// microsandbox workload test — mirrors modal_sandbox_workload.py step for step.
// Same actions box.ts performs: restricted-egress free-tier box, persistence,
// npm via allowlist, blocked domain, background proc, 20s cmd, memory probe,
// getRunning re-attach, concurrent sandbox attempt, unrestricted (trial) box.
import { Sandbox, Rule, Destination, NetworkPolicy } from "microsandbox"

process.env.MSB_BACKEND = "remote"
process.env.MSB_API_KEY = "msb_ak_live_aaa2b658e8dbcb031a3bd15d2c9e68a37a450c9fdbc069949b8d581c664be631"

const t0 = Date.now()
const elapsed = () => `${Date.now() - t0}ms`
const name = `devin-wl-${Date.now().toString(36)}`

const exec = (sb, cmd, ms = 60000) =>
  sb.execWith("/bin/sh", (b) => b.args(["-c", cmd]).timeoutMilliseconds(ms).stdinNull())

const run = async (label, cmd, ms) => {
  const t = Date.now()
  const out = await exec(current, cmd, ms)
  const text = [out.stdout(), out.stderr()].filter(Boolean).join("\n").trim()
  console.log(`[${label}] ${Date.now() - t}ms rc=${out.success ? 0 : 1} :: ${text.slice(0, 300).replace(/\n/g, " | ")}`)
  return out
}

let current

// Same restricted set as the Modal test: npm registry + pypi only.
const restricted = {
  defaultEgress: "deny",
  defaultIngress: "allow",
  rules: [
    Rule.allowDns(),
    Rule.allowEgress(Destination.domainSuffix("npmjs.org")),
    Rule.allowEgress(Destination.domainSuffix("pypi.org")),
    Rule.allowEgress(Destination.domainSuffix("pythonhosted.org")),
  ],
}

try {
  console.log(`[A] creating restricted sandbox ${name}`)
  const tc = Date.now()
  const sb = await Sandbox.builder(name)
    .image("node:22-bookworm")
    .cpus(1)
    .memory(1024)
    .ephemeral(true)
    .idleTimeoutSeconds(120)
    .maxDurationSeconds(600)
    .labels({ app: "devin-workload" })
    .network((n) => n.policy(restricted))
    .connectOrCreate()
  current = sb
  console.log(`[A] created in ${Date.now() - tc}ms id=${sb.id}`)

  await run("toolchain", "node --version && npm --version && free -m | head -2")

  await run("write-state", "mkdir -p /tmp/work && echo 'hello-from-turn-1' > /tmp/work/state.txt")
  await run("persistence", "cat /tmp/work/state.txt")

  await run("node-compute", "node -e \"let s=0; for(let i=1;i<=1000000;i++) s+=i; console.log('sum='+s)\"")

  await run("npm-install", "cd /tmp/work && npm init -y >/dev/null 2>&1 && npm install lodash --no-audit --no-fund 2>&1 | tail -3", 90000)

  await run("blocked-domain", "curl -sS -m 8 -o /dev/null -w '%{http_code}' https://github.com || echo BLOCKED", 20000)

  await run("bg-proc", "nohup sh -c 'for i in 1 2 3; do echo tick$i >> /tmp/work/bg.log; sleep 1; done' >/dev/null 2>&1 &")
  await new Promise((r) => setTimeout(r, 4000))
  await run("bg-read", "cat /tmp/work/bg.log")

  await run("long-cmd", "sleep 20 && echo long-cmd-done", 40000)

  await run("memory-probe", "node -e \"const a=new Array(8e7).fill(0); console.log('alloc-ok', Math.round(process.memoryUsage().rss/1e6), 'MB')\" || echo OOM", 60000)

  // Re-attach by name while alive — the crash-resume path (getOrCreateBox).
  const tc2 = Date.now()
  const re = await Sandbox.getRunning(name)
  current = re
  console.log(`[A2] getRunning re-attach in ${Date.now() - tc2}ms id=${re.id}`)
  await run("reattach-read", "cat /tmp/work/state.txt")

  // Concurrency probe — provider plan allows ONE sandbox. Attempt B while A lives.
  const nameB = `${name}-b`
  try {
    const tb = Date.now()
    const sbB = await Sandbox.builder(nameB)
      .image("node:22-bookworm").cpus(1).memory(1024).ephemeral(true)
      .idleTimeoutSeconds(60).maxDurationSeconds(120)
      .connectOrCreate()
    console.log(`[B] CONCURRENT sandbox created in ${Date.now() - tb}ms id=${sbB.id} (plan allowed it!)`)
    current = sbB
    await run("B-unrestricted", "node --version && curl -sS -m 8 -o /dev/null -w 'google=%{http_code}' https://google.com || echo NETFAIL", 20000)
    await sbB.stop().catch(() => {})
    await Sandbox.remove(nameB).catch(() => {})
  } catch (e) {
    console.log(`[B] concurrent create FAILED as expected: ${String(e.message ?? e).slice(0, 200)}`)
  }

  const td = Date.now()
  await sb.stop().catch((e) => console.log("stop err:", e.message))
  await Sandbox.remove(name).catch((e) => console.log("remove err:", e.message))
  console.log(`[cleanup] teardown in ${Date.now() - td}ms`)
} catch (e) {
  console.error("FAILED:", e)
}
console.log(`total ${elapsed()}`)
