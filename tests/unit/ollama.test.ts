import { afterEach, describe, expect, mock, test } from "bun:test"

import { probe } from "../../src/probe"

const ORIGIN = "http://ollama.test"
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

type Call = { url: string; init?: RequestInit }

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

describe("Ollama inventory", () => {
  test("lists tags with loaded context and no metadata requests beyond one per model", async () => {
    const calls: Call[] = []
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, init })
      if (new Headers(init?.headers).get("Authorization") !== "Bearer secret") {
        return new Response(null, { status: 401 })
      }
      if (url === ORIGIN) return new Response("Ollama is running", { status: 200 })
      if (url === `${ORIGIN}/api/tags`) {
        return Response.json({
          models: [
            { name: "llama3.2:latest", model: "llama3.2:latest" },
            { name: "qwen2.5:latest", model: "qwen2.5:latest" },
            { name: "nomic-embed-text:latest", model: "nomic-embed-text:latest" },
          ],
        })
      }
      if (url === `${ORIGIN}/api/ps`) {
        return Response.json({
          models: [{ name: "llama3.2:latest", model: "llama3.2:latest", context_length: 8192 }],
        })
      }
      if (url === `${ORIGIN}/api/show`) {
        const body = JSON.parse(String(init?.body)) as { model: string }
        const responses: Record<string, unknown> = {
          "llama3.2:latest": { capabilities: ["completion", "tools", "vision"] },
          // Advertised maximum must not be reported as measured loaded context.
          "qwen2.5:latest": { capabilities: ["completion"], model_info: { "qwen.context_length": 131072 } },
          "nomic-embed-text:latest": { capabilities: ["embedding"] },
        }
        return Response.json(responses[body.model] ?? {})
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    const result = await probe(ORIGIN, "ollama", { apiKey: "secret", includeUnloaded: true })

    expect(result.models).toEqual([
      { id: "llama3.2:latest", context: 8192, toolcall: true, vision: true },
      { id: "qwen2.5:latest", context: 0, toolcall: false, vision: false },
    ])
    const shows = calls.filter((call) => call.url === `${ORIGIN}/api/show`)
    expect(shows).toHaveLength(3)
    expect(calls.every((call) => new Headers(call.init?.headers).get("Authorization") === "Bearer secret")).toBe(true)
  })

  test("keeps loaded-only behavior and the /api/ps source by default", async () => {
    const calls: Call[] = []
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calls.push({ url, init })
      if (new Headers(init?.headers).get("Authorization") !== "Bearer secret") {
        return new Response(null, { status: 401 })
      }
      if (url === ORIGIN) return new Response("Ollama is running", { status: 200 })
      if (url === `${ORIGIN}/api/ps`) {
        return Response.json({
          models: [
            { name: "chat", model: "chat:latest", context_length: 4096 },
            { name: "embed", model: "embed:latest", context_length: 512 },
          ],
        })
      }
      if (url === `${ORIGIN}/api/show`) {
        const body = JSON.parse(String(init?.body)) as { model: string }
        return Response.json(
          body.model === "chat:latest"
            ? { capabilities: ["completion", "tools"] }
            : { capabilities: ["embedding"] },
        )
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    const result = await probe(ORIGIN, "ollama", { apiKey: "secret" })

    expect(result.models).toEqual([{ id: "chat", context: 4096, toolcall: true, vision: false }])
    expect(calls.some((call) => call.url === `${ORIGIN}/api/tags`)).toBe(false)
  })

  test("isolates per-model metadata failures and loaded-state fallback", async () => {
    const capture = captureWarnings()
    try {
      globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        if (url === ORIGIN) return new Response("Ollama is running", { status: 200 })
        if (url === `${ORIGIN}/api/tags`) {
          return Response.json({
            models: [
              { name: "good", model: "good:latest" },
              { name: "broken", model: "broken:latest" },
            ],
          })
        }
        if (url === `${ORIGIN}/api/ps`) return new Response(null, { status: 503 })
        if (url === `${ORIGIN}/api/show`) {
          const body = JSON.parse(String(init?.body)) as { model: string }
          if (body.model === "broken:latest") return new Response(null, { status: 500 })
          return Response.json({ capabilities: ["completion", "tools"] })
        }
        return new Response(null, { status: 404 })
      }) as unknown as typeof fetch

      const result = await probe(ORIGIN, "ollama", { includeUnloaded: true })

      expect(result.models).toEqual([
        { id: "good", context: 0, toolcall: true, vision: false },
        { id: "broken", context: 0, toolcall: false, vision: false },
      ])
      expect(capture.warnings.join("\n")).toContain("metadata unavailable for 1")
    } finally {
      capture.restore()
    }
  })

  test("distinguishes an empty inventory from a malformed one", async () => {
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === ORIGIN) return new Response("Ollama is running", { status: 200 })
      if (url === `${ORIGIN}/api/tags`) return Response.json({ models: [] })
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch
    await expect(probe(ORIGIN, "ollama", { includeUnloaded: true })).resolves.toEqual({
      kind: "ollama",
      models: [],
    })

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === ORIGIN) return new Response("Ollama is running", { status: 200 })
      if (url === `${ORIGIN}/api/tags`) return Response.json({ models: "not-an-array" })
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch
    await expect(probe(ORIGIN, "ollama", { includeUnloaded: true })).rejects.toThrow("invalid response")
  })
})
