import { afterEach, describe, expect, mock, test } from "bun:test"

import { probe } from "../../src/probe"

const ORIGIN = "http://lmstudio.test"
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function mockServer(listing: unknown) {
  const calls: string[] = []
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    if (url === `${ORIGIN}/lmstudio-greeting`) return Response.json({ lmstudio: true })
    if (url === `${ORIGIN}/api/v0/models`) {
      return typeof listing === "string" ? new Response(listing, { status: 200 }) : Response.json(listing)
    }
    return new Response(null, { status: 404 })
  }) as unknown as typeof fetch
  return calls
}

function captureWarnings() {
  const warnings: string[] = []
  const realWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "))
  }
  return {
    warnings,
    restore: () => {
      console.warn = realWarn
    },
  }
}

describe("LM Studio inventory", () => {
  test("lists loaded and downloaded llm/vlm models when includeUnloaded is set", async () => {
    mockServer({
      data: [
        {
          id: "loaded-llm",
          type: "llm",
          state: "loaded",
          loaded_context_length: 8192,
          max_context_length: 32768,
          capabilities: ["tool_use"],
        },
        { id: "downloaded-vlm", type: "vlm", state: "not-loaded", max_context_length: 16384 },
        { id: "zero-loaded", type: "llm", state: "loaded", loaded_context_length: 0, max_context_length: 2048 },
        { id: "embed", type: "embeddings", state: "loaded", max_context_length: 1024 },
        { id: "mystery", type: "classifier", state: "loaded" },
      ],
    })

    const result = await probe(ORIGIN, "lmstudio", { includeUnloaded: true })

    expect(result.models).toEqual([
      { id: "loaded-llm", context: 8192, toolcall: true, vision: false },
      { id: "downloaded-vlm", context: 16384, toolcall: false, vision: true },
      { id: "zero-loaded", context: 2048, toolcall: false, vision: false },
    ])
  })

  test("keeps loaded-only behavior by default", async () => {
    const calls = mockServer({
      data: [
        { id: "loaded-llm", type: "llm", state: "loaded", loaded_context_length: 8192 },
        { id: "downloaded-vlm", type: "vlm", state: "not-loaded", max_context_length: 16384 },
      ],
    })

    const result = await probe(ORIGIN, "lmstudio")

    expect(result.models).toEqual([{ id: "loaded-llm", context: 8192, toolcall: false, vision: false }])
    expect(calls).toContain(`${ORIGIN}/api/v0/models`)
  })

  test("keeps valid records when others are malformed", async () => {
    const capture = captureWarnings()
    try {
      mockServer({
        data: [
          { id: "ok", type: "llm", state: "loaded", loaded_context_length: 4096 },
          { id: "id-only" },
          { id: "missing-state", type: "llm" },
          { type: "llm", state: "loaded" },
        ],
      })

      const result = await probe(ORIGIN, "lmstudio")

      expect(result.models).toEqual([{ id: "ok", context: 4096, toolcall: false, vision: false }])
      expect(capture.warnings.join("\n")).toContain("skipped 3 invalid")
    } finally {
      capture.restore()
    }
  })

  test("rejects an entirely malformed inventory but accepts authoritative empty or unsupported inventory", async () => {
    mockServer({ data: [{ id: "id-only" }] })
    await expect(probe(ORIGIN, "lmstudio")).rejects.toThrow("invalid response")

    mockServer({ data: [] })
    await expect(probe(ORIGIN, "lmstudio")).resolves.toEqual({ kind: "lmstudio", models: [] })

    // A present, documented type that is not chat-capable is valid inventory
    // and produces an authoritative empty catalog.
    mockServer({ data: [{ id: "classifier", type: "classifier", state: "loaded" }] })
    await expect(probe(ORIGIN, "lmstudio")).resolves.toEqual({ kind: "lmstudio", models: [] })
  })
})
