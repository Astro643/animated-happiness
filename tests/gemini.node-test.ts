import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it, mock } from "node:test"

process.env.GEMINI_API_KEY = "test-key"
const { MODELS, verifyModels } = await import("../app/lib/gemini.ts")

describe("model names", () => {
  it("every default is a non-empty model id", () => {
    for (const [role, id] of Object.entries(MODELS)) assert.match(id, /^gemini-[\w.-]+$/, role)
  })
})

describe("verifyModels", () => {
  let warnings: string[]
  beforeEach(() => {
    warnings = []
    mock.method(console, "warn", (...args: unknown[]) => void warnings.push(args.join(" ")))
  })
  afterEach(() => mock.restoreAll())

  const listing = (names: string[], status = 200) =>
    mock.method(globalThis, "fetch", async () =>
      status === 200 ? Response.json({ models: names.map((name) => ({ name: `models/${name}` })) }) : new Response("no", { status }),
    )

  const everything = [
    ...Object.values(MODELS),
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
    "gemini-flash-lite-latest",
  ]

  it("is silent when every configured model is available", async () => {
    listing(everything)
    await verifyModels()
    assert.deepEqual(warnings, [])
  })

  it("names the models your key cannot see", async () => {
    listing(["gemini-flash-latest"])
    await verifyModels()
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], new RegExp(MODELS.agent))
    assert.match(warnings[0], /may still work/)
  })

  it("does not cry wolf when the list itself is unavailable", async () => {
    listing([], 403)
    await verifyModels()
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /could not list models \(403\)/)
  })

  it("never throws, even if the network is down", async () => {
    mock.method(globalThis, "fetch", async () => {
      throw new Error("offline")
    })
    await assert.doesNotReject(verifyModels())
  })

  it("follows pagination", async () => {
    const pages = [
      { models: everything.slice(0, 2).map((n) => ({ name: `models/${n}` })), nextPageToken: "p2" },
      { models: everything.slice(2).map((n) => ({ name: `models/${n}` })) },
    ]
    let i = 0
    mock.method(globalThis, "fetch", async () => Response.json(pages[i++]))
    await verifyModels()
    assert.deepEqual(warnings, [])
    assert.equal(i, 2)
  })
})
