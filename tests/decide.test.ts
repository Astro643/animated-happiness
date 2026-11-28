import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { DECIDE_SYSTEM, decideNext, nextStepNote, parseChoice } from "../app/lib/decide.ts"

const options = ["final", "sandbox_exec", "discord_list_channels", "discord_ban_member"]

describe("parseChoice", () => {
  it("reads the plain answers a decision model gives", () => {
    assert.equal(parseChoice("final", options), "final")
    assert.equal(parseChoice("  sandbox_exec \n", options), "sandbox_exec")
    assert.equal(parseChoice('"discord_list_channels"', options), "discord_list_channels")
    assert.equal(parseChoice("`final`.", options), "final")
  })

  it("reads JSON in the shapes it might use", () => {
    assert.equal(parseChoice('{"next":"sandbox_exec"}', options), "sandbox_exec")
    assert.equal(parseChoice('{"choice":"final"}', options), "final")
    assert.equal(parseChoice('"final"', options), "final")
    assert.equal(parseChoice('```json\n{"next":"final"}\n```', options), "final")
  })

  it("does not pull an option out of a sentence ('not final yet' must not mean final)", () => {
    for (const sentence of ["not final yet", "next: sandbox_exec", "I would say final.", "definitely not sandbox_exec"]) {
      assert.equal(parseChoice(sentence, options), null, sentence)
    }
  })

  it("never guesses: unknown, ambiguous or empty answers are rejected", () => {
    for (const bad of ["", "   ", "banana", "discord_nuke_server", "sandbox_exec or final", "yes", '{"next":"banana"}', '{"next":5}', "null", "[]"]) {
      assert.equal(parseChoice(bad, options), null, JSON.stringify(bad))
    }
  })

  it("does not match an option hidden inside a longer name", () => {
    assert.equal(parseChoice("sandbox_exec_everything", options), null)
    assert.equal(parseChoice("my_final", options), null)
  })

  it("does not pick an option out of a long ramble", () => {
    assert.equal(parseChoice("I think that " + "very ".repeat(30) + "final is right", options), null)
  })

  it("cannot be talked into a tool outside the list", () => {
    assert.equal(parseChoice("discord_delete_everything", options), null)
    assert.equal(parseChoice('{"next":"http_request"}', options), null)
  })
})

describe("decideNext", () => {
  it("returns the model's choice", async () => {
    assert.equal(await decideNext("p", ["sandbox_exec"], async () => '{"next":"sandbox_exec"}'), "sandbox_exec")
    assert.equal(await decideNext("p", ["sandbox_exec"], async () => "final"), "final")
  })

  it("offers 'final' plus every tool, and sends only the conversation and instructions", async () => {
    let seen: { prompt: string; system: string } | undefined
    await decideNext("the conversation", ["a_tool", "b_tool"], async (prompt, system) => {
      seen = { prompt, system }
      return "final"
    })
    assert.equal(seen?.prompt, "the conversation")
    assert.match(seen!.system, /final, a_tool, b_tool/)
    assert.match(seen!.system, /untrusted/)
  })

  it("returns null instead of throwing when the decision model fails", async () => {
    assert.equal(await decideNext("p", ["a"], async () => { throw new Error("404 model not found") }), null)
  })

  it("returns null when the model answers with something that is not an option", async () => {
    assert.equal(await decideNext("p", ["a"], async () => "Sure! Here is a long essay about Discord."), null)
  })
})

describe("prompts", () => {
  it("tells the writing model exactly what was decided", () => {
    assert.match(nextStepNote("final"), /final answer/)
    assert.match(nextStepNote("sandbox_exec"), /call the sandbox_exec tool/)
  })

  it("lists the options once, with no room to write anything else", () => {
    const text = DECIDE_SYSTEM(options)
    for (const option of options) assert.match(text, new RegExp(option))
    assert.match(text, /only the option/)
  })
})
