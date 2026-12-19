import { afterEach, describe, expect, mock, test } from "bun:test"

import { probe } from "../../src/probe"

const ORIGIN = "http://omlx.test"
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

type Call = { url: string; init?: RequestInit }

function mockServer(models: unknown) {
  const calls: Call[] = []
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init })
    if (url === `${ORIGIN}/health`) return Response.json({ status: "ok", engine_pool: { model_count: 3 } })
    if (url === `${ORIGIN}/v1/models/status`) {
      return typeof models === "string" ? new Response(models, { status: 200 }) : Response.json({ models })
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

const inventory = [
  { id: "chat", loaded: true, model_type: "llm", max_context_window: 8192 },
  { id: "vision", loaded: false, model_type: "vlm", max_context_window: 4096 },
  { id: "embed", loaded: true, model_type: "embedding" },
  { id: "unknown", loaded: true, model_type: "classifier" },
]

describe("oMLX inventory", () => {
  test("lists llm/vlm inventory including unloaded models when opted in", async () => {
    const calls = mockServer(inventory)

    const result = await probe(ORIGIN, "omlx", { includeUnloaded: true })

    expect(result.models).toEqual([
      // The status endpoint has no tools field; true preserves prior behavior.
      { id: "chat", context: 8192, toolcall: true, vision: false },
      { id: "vision", context: 4096, toolcall: true, vision: true },
    ])
    const status = calls.find((call) => call.url === `${ORIGIN}/v1/models/status`)
    expect(status).toBeDefined()
  })

  test("keeps loaded-only behavior by default and sends the target key", async () => {
    const calls = mockServer(inventory)

    const result = await probe(ORIGIN, "omlx", { apiKey: "secret" })

    expect(result.models).toEqual([{ id: "chat", context: 8192, toolcall: true, vision: false }])
    expect(calls.every((call) => new Headers(call.init?.headers).get("Authorization") === "Bearer secret")).toBe(true)
  })

  test("keeps valid records when others are malformed", async () => {
    const capture = captureWarnings()
    try {
      mockServer([
        { id: "chat", loaded: true, model_type: "llm", max_context_window: 2048 },
        { id: "missing-loaded", model_type: "llm" },
        { id: "bad-type", loaded: true, model_type: 7 },
        7,
      ])

      const result = await probe(ORIGIN, "omlx")

      expect(result.models).toEqual([{ id: "chat", context: 2048, toolcall: true, vision: false }])
      expect(capture.warnings.join("\n")).toContain("skipped 3 invalid")
    } finally {
      capture.restore()
    }
  })

  test("rejects an entirely malformed inventory but accepts authoritative empty or nonchat inventory", async () => {
    mockServer([{ id: "missing-loaded", model_type: "llm" }])
    await expect(probe(ORIGIN, "omlx")).rejects.toThrow("invalid response")

    mockServer([])
    await expect(probe(ORIGIN, "omlx")).resolves.toEqual({ kind: "omlx", models: [] })

    mockServer([{ id: "embed", loaded: false, model_type: "embedding" }])
    await expect(probe(ORIGIN, "omlx")).resolves.toEqual({ kind: "omlx", models: [] })
  })
})
