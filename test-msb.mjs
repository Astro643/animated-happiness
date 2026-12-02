// Quick microsandbox smoke test: create -> exec -> inspect -> delete
import { Sandbox, Rule, Destination } from "microsandbox"

process.env.MSB_BACKEND = "remote"
process.env.MSB_API_KEY = "msb_ak_live_aaa2b658e8dbcb031a3bd15d2c9e68a37a450c9fdbc069949b8d581c664be631"

const t0 = Date.now()
const name = `devin-test-${Date.now().toString(36)}`

try {
  console.log("creating sandbox", name)
  const sb = await Sandbox.builder(name)
    .image("node:22-bookworm")
    .cpus(1)
    .memory(1024)
    .ephemeral(true)
    .idleTimeoutSeconds(120)
    .maxDurationSeconds(300)
    .labels({ app: "devin-test" })
    .connectOrCreate()
  console.log(`created in ${Date.now() - t0}ms — id=${sb.id} name=${sb.name}`)

  const t1 = Date.now()
  const out = await sb.execWith("/bin/sh", (b) =>
    b.args(["-c", "echo hello-from-sandbox; uname -a; node --version; df -h / | tail -1; free -m | head -2"])
      .timeoutMilliseconds(30000)
      .stdinNull(),
  )
  console.log(`exec done in ${Date.now() - t1}ms, success=${out.success}`)
  console.log("--- stdout ---")
  console.log(out.stdout())
  console.log("--- stderr ---")
  console.log(out.stderr())

  // test egress (free plan restricts; try anyway to see behavior)
  const net = await sb.execWith("/bin/sh", (b) =>
    b.args(["-c", "curl -sS -m 8 -o /dev/null -w '%{http_code}' https://pypi.org || echo NETFAIL"]).timeoutMilliseconds(20000).stdinNull(),
  )
  console.log("egress test:", net.stdout(), net.stderr())

  const t2 = Date.now()
  await sb.stop().catch((e) => console.log("stop err:", e.message))
  await Sandbox.remove(name).catch((e) => console.log("remove err:", e.message))
  console.log(`teardown in ${Date.now() - t2}ms`)
} catch (e) {
  console.error("FAILED:", e)
}
console.log(`total ${Date.now() - t0}ms`)
