// Isolate the npm-install failure: is registry.npmjs.org reachable under the policy at all?
import { Sandbox, Rule, Destination } from "microsandbox"

process.env.MSB_BACKEND = "remote"
process.env.MSB_API_KEY = "msb_ak_live_aaa2b658e8dbcb031a3bd15d2c9e68a37a450c9fdbc069949b8d581c664be631"

const name = `devin-eg-${Date.now().toString(36)}`
const policy = {
  defaultEgress: "deny",
  defaultIngress: "allow",
  rules: [
    Rule.allowDns(),
    Rule.allowEgress(Destination.domainSuffix("npmjs.org")),
    Rule.allowEgress(Destination.domainSuffix("npmjs.com")),
    Rule.allowEgress(Destination.domainSuffix("nodejs.org")),
    Rule.allowEgress(Destination.domainSuffix("pypi.org")),
    Rule.allowEgress(Destination.domainSuffix("pythonhosted.org")),
  ],
}

const run = async (sb, label, cmd, ms = 30000) => {
  const t = Date.now()
  const out = await sb.execWith("/bin/sh", (b) => b.args(["-c", cmd]).timeoutMilliseconds(ms).stdinNull())
  const text = [out.stdout(), out.stderr()].filter(Boolean).join("\n").trim()
  console.log(`[${label}] ${Date.now() - t}ms :: ${text.slice(0, 250).replace(/\n/g, " | ")}`)
}

try {
  const sb = await Sandbox.builder(name)
    .image("node:22-bookworm").cpus(1).memory(1024).ephemeral(true)
    .idleTimeoutSeconds(120).maxDurationSeconds(300)
    .network((n) => n.policy(policy))
    .connectOrCreate()
  console.log("created", sb.id)

  await run(sb, "dns", "getent hosts registry.npmjs.org | head -2")
  await run(sb, "curl-npmjs", "curl -sS -m 10 -o /dev/null -w 'npmjs=%{http_code}\\n' https://registry.npmjs.org/lodash || echo CURLFAIL")
  await run(sb, "curl-pypi", "curl -sS -m 10 -o /dev/null -w 'pypi=%{http_code}\\n' https://pypi.org/simple/ || echo CURLFAIL")
  await run(sb, "npm-ping", "npm ping 2>&1 | tail -3", 45000)
  await run(sb, "npm-install", "mkdir -p /tmp/w && cd /tmp/w && npm init -y >/dev/null 2>&1 && timeout 60 npm install lodash --no-audit --no-fund 2>&1 | tail -4", 90000)

  await sb.stop().catch(() => {})
  await Sandbox.remove(name).catch(() => {})
} catch (e) {
  console.error("FAILED:", e)
}
