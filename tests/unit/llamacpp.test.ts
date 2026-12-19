import { afterEach, describe, expect, mock, test } from "bun:test"

import { probe } from "../../src/probe"

const ORIGIN = "http://llamacpp.test"
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

// Synthetic llama.cpp server: the root reports the Server header that detect
// uses, and every other route must be declared or is a closed 404.
function mockServer(routes: Record<string, () => Response>) {
  const calls: string[] = []
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    const route = routes[url]
    if (route) return route()
    return new Response(null, { status: 404 })
  }) as unknown as typeof fetch
  return calls
}

function detectedRoot() {
  return new Response("", { status: 200, headers: { Server: "llama.cpp" } })
}

describe("llama.cpp capabilities", () => {
  test("keeps /props capabilities when slot context is the only context", async () => {
    const calls = mockServer({
      [ORIGIN]: detectedRoot,
      [`${ORIGIN}/props`]: () =>
        Response.json({
          modalities: { vision: true, audio: false },
          chat_template_caps: { supports_tools: true },
        }),
      [`${ORIGIN}/slots`]: () => Response.json([{ n_ctx: 8192 }]),
      [`${ORIGIN}/v1/models`]: () =>
        Response.json({ data: [{ id: "qwen", meta: { n_ctx: 1024 } }] }),
    })

    const result = await probe(ORIGIN, "llamacpp")

    expect(result.kind).toBe("llamacpp")
    expect(result.models).toEqual([{ id: "qwen", context: 8192, toolcall: true, vision: true }])
    expect(calls).toContain(`${ORIGIN}/props`)
    expect(calls).toContain(`${ORIGIN}/slots`)
  })

  test("preserves reported false capabilities and context", async () => {
    mockServer({
      [ORIGIN]: detectedRoot,
      [`${ORIGIN}/props`]: () =>
        Response.json({
          default_generation_settings: { n_ctx: 4096 },
          modalities: { vision: false },
          chat_template_caps: { supports_tools: false },
        }),
      [`${ORIGIN}/v1/models`]: () => Response.json({ data: [{ id: "plain" }] }),
    })

    const result = await probe(ORIGIN, "llamacpp")

    expect(result.models).toEqual([{ id: "plain", context: 4096, toolcall: false, vision: false }])
  })

  test("falls back safely when runtime information is absent", async () => {
    mockServer({
      [ORIGIN]: detectedRoot,
      [`${ORIGIN}/v1/models`]: () =>
        Response.json({ data: [{ id: "meta-only", meta: { n_ctx_train: 2048 } }] }),
    })

    const result = await probe(ORIGIN, "llamacpp")

    expect(result.models).toEqual([{ id: "meta-only", context: 2048, toolcall: false, vision: false }])
  })
})
