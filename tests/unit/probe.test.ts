import { afterEach, describe, expect, mock, test } from "bun:test"

import { probe } from "../../src/probe"

const ORIGIN = "http://ambiguous.test"
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

// One synthetic server that answers both the earliest Ollama detector and the
// later llama-swap detector. Auto discovery therefore reports "ollama" even
// though the configured kind is llama-swap.
function mockAmbiguous() {
  const calls: string[] = []
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    if (url === ORIGIN) return new Response("Ollama is running", { status: 200 })
    if (url === `${ORIGIN}/v1/models`) {
      return Response.json({ data: [{ id: "m", owned_by: "llama-swap" }] })
    }
    if (url === `${ORIGIN}/running`) {
      return Response.json({ running: [{ model: "m", state: "ready" }] })
    }
    if (url === `${ORIGIN}/upstream/m/props`) {
      return Response.json({ default_generation_settings: { n_ctx: 2048 } })
    }
    return new Response(null, { status: 404 })
  }) as unknown as typeof fetch
  return calls
}

describe("target discovery mode", () => {
  test("explicit kind probes its own detector despite an earlier match", async () => {
    const calls = mockAmbiguous()

    const result = await probe(ORIGIN, "llamaswap")

    expect(result.kind).toBe("llamaswap")
    expect(result.models).toEqual([{ id: "m", context: 2048, toolcall: false, vision: false, live: true }])
    // The successful named probe must not waste requests on auto discovery.
    expect(calls).not.toContain(ORIGIN)
  })

  test("implicit defaults keep auto detection plus the expected-kind filter", async () => {
    mockAmbiguous()

    await expect(probe(ORIGIN, "llamaswap", {}, { auto: true })).rejects.toThrow(
      `Expected llamaswap at ${ORIGIN} but detected ollama`,
    )
  })

  test("a failing explicit detector still reports the backend it found", async () => {
    mockAmbiguous()

    await expect(probe(ORIGIN, "vllm")).rejects.toThrow(
      `Expected vllm at ${ORIGIN} but detected ollama`,
    )
  })

  test("mismatch diagnostics do not run the failed named detector again", async () => {
    let greetings = 0
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${ORIGIN}/lmstudio-greeting`) {
        greetings += 1
        if (greetings > 1) return Response.json({ lmstudio: true })
        return new Response(null, { status: 503 })
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    await expect(probe(ORIGIN, "lmstudio")).rejects.toThrow("No supported local provider detected")
    expect(greetings).toBe(1)
  })
})
