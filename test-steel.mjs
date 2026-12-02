// Steel.dev workload test — mirrors sandbox_browse usage + extra actions.
import Steel from "steel-sdk"

const key = "ste-RDNAiCEyFzsFFGalvTLzQAqNVGqSFYhrNGswlDCAY6phrZFAAGDDwcoSchjiGMWqLLduEouXkQdT6odtyR6g13jS4uopfiu3QlD"
const PROJECT="52dfe399-f8e2-46a2-a8a1-ff0627661679"
const client = new Steel({ steelAPIKey: key })
const t0 = Date.now()
const el = () => `${Date.now() - t0}ms`

const cmds = (sessionId, commands) => client.sessions.commands(sessionId, { commands })
const show = (label, results) =>
  console.log(`[${label}]`, JSON.stringify((results ?? []).map(r => ({ c: r.command, ok: r.ok, v: typeof r.value === "string" ? r.value.slice(0, 120) : r.value, e: r.error ? JSON.stringify(r.error).slice(0, 120) : undefined }))).slice(0, 500))

let sessionId
try {
  // 1. create
  let t = Date.now()
  const s = await client.sessions.create({ projectId: PROJECT, headless: true, timeout: 15 * 60 * 1000, inactivityTimeout: 5 * 60 * 1000 })
  sessionId = s.id
  console.log(`[create] ${Date.now() - t}ms id=${sessionId} debugUrl=${s.debugUrl ?? s.websocketUrl ?? "?"}`)

  // 2. navigate example.com
  t = Date.now()
  let r = await cmds(sessionId, [{ command: "navigate", url: "https://example.com" }])
  console.log(`[nav example.com] ${Date.now() - t}ms`); show("nav", r.results)

  // 3. extract — same script agent-tools uses
  t = Date.now()
  r = await cmds(sessionId, [{ command: "eval", script: `JSON.stringify({title:document.title,url:location.href,text:(document.body?.innerText||"").replace(/\\s+/g," ").slice(0,400)})` }])
  console.log(`[extract] ${Date.now() - t}ms`); show("extract", r.results)

  // 4. navigate + click: the-internet has a link "Click Here" -> /abtest
  t = Date.now()
  r = await cmds(sessionId, [{ command: "navigate", url: "https://the-internet.herokuapp.com/" }])
  console.log(`[nav herokuapp] ${Date.now() - t}ms`); show("nav2", r.results)

  t = Date.now()
  r = await cmds(sessionId, [{ command: "click", target: { text: "Click Here" } }])
  console.log(`[click 'Click Here'] ${Date.now() - t}ms`); show("click", r.results)

  t = Date.now()
  r = await cmds(sessionId, [{ command: "eval", script: "JSON.stringify({url:location.href,title:document.title})" }])
  console.log(`[post-click url] ${Date.now() - t}ms`); show("postclick", r.results)

  // 5. form fill: httpbin form
  t = Date.now()
  r = await cmds(sessionId, [{ command: "navigate", url: "https://httpbin.org/forms/post" }])
  console.log(`[nav httpbin form] ${Date.now() - t}ms`); show("nav3", r.results)

  t = Date.now()
  r = await cmds(sessionId, [{ command: "fill", target: { label: "customerName" }, value: "Devin Test" }])
  console.log(`[fill customerName] ${Date.now() - t}ms`); show("fill", r.results)

  t = Date.now()
  r = await cmds(sessionId, [{ command: "eval", script: "JSON.stringify({val:document.querySelector('input[name=customerName]')?.value})" }])
  console.log(`[verify fill] ${Date.now() - t}ms`); show("verify", r.results)

  // 6. scroll + type + press
  t = Date.now()
  r = await cmds(sessionId, [
    { command: "scroll", direction: "down", amount: 600 },
    { command: "press", key: "Tab" },
  ])
  console.log(`[scroll+press] ${Date.now() - t}ms`); show("scroll", r.results)

  // 7. session reuse is implicit; now concurrency probe — second session
  t = Date.now()
  try {
    const s2 = await client.sessions.create({ projectId: PROJECT, headless: true, timeout: 5 * 60 * 1000, inactivityTimeout: 60 * 1000 })
    console.log(`[create-2 concurrent] ${Date.now() - t}ms id=${s2.id}`)
    await client.sessions.release({ sessionId: s2.id }).catch(e => console.log("release2 err", String(e).slice(0, 120)))
  } catch (e) {
    console.log(`[create-2] FAILED ${Date.now() - t}ms: ${String(e.message ?? e).slice(0, 200)}`)
  }

  // 8. retrieve session state
  t = Date.now()
  const info = await client.sessions.retrieve(sessionId)
  console.log(`[retrieve] ${Date.now() - t}ms status=${info.status}`)

  // 9. release
  t = Date.now()
  await client.sessions.release({ sessionId })
  console.log(`[release] ${Date.now() - t}ms`)
  sessionId = null
} catch (e) {
  console.error("FAILED:", e)
} finally {
  if (sessionId) await client.sessions.release({ sessionId }).catch(() => {})
}
console.log(`total ${el()}`)
