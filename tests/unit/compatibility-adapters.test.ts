import { afterAll, afterEach, describe, expect, mock, test } from "bun:test"

import { buildModels } from "../../src/models"
import { probe } from "../../src/probe"

// Focused synthetic coverage for the release adapters that had no unit tests:
// vLLM, Exo and MLX-VLM. Every server here is invented. Undeclared routes are
// closed 404s, so a URL that drifts out of the fixture cannot reach a network.
//
// Assumptions about wire formats are labelled next to the fixtures. They were
// derived from the adapters' own schemas and the public provider APIs, not from
// a live server.

const VLLM = "http://vllm.test"
const EXO = "http://exo.test"
const MLXVLM = "http://mlxvlm.test"

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

// Defensive second restore: afterEach already runs even on failure, but this
// makes the file's no-network guarantee explicit for the whole suite.
afterAll(() => {
  globalThis.fetch = originalFetch
})

type Call = { url: string; init?: RequestInit }
type Handler = (init?: RequestInit) => Response

function json(body: unknown, init?: ResponseInit) {
  return Response.json(body, init)
}

function mockServer(routes: Record<string, Handler>) {
  const calls: Call[] = []
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init })
    const handler = routes[url]
    return handler ? handler(init) : new Response(null, { status: 404 })
  }) as unknown as typeof fetch
  return calls
}

// Reject any request that does not carry the target key, so an adapter that
// forgets to pass the probe headers through fails detection instead of passing.
function requireBearer(key: string, handler: Handler): Handler {
  return (init) =>
    new Headers(init?.headers).get("Authorization") === `Bearer ${key}`
      ? handler(init)
      : new Response(null, { status: 401 })
}

function onlyBearer(calls: Call[], key: string) {
  return calls.every((call) => new Headers(call.init?.headers).get("Authorization") === `Bearer ${key}`)
}

// vLLM's OpenAI server reports `owned_by: "vllm"` and serves /v1/models with
// context in `max_model_len`. Ownership is the detector's backend marker; the
// generic HTTP Server header is not part of the model API.
const VLLM_LISTING = {
  object: "list",
  data: [
    { id: "example-org/text-chat", object: "model", owned_by: "vllm", max_model_len: 8192 },
    { id: "example-org/vision-vl-model", object: "model", owned_by: "vllm", max_model_len: 32768 },
    { id: "example-org/embedding-style-model", object: "model", owned_by: "vllm" },
  ],
}

describe("vLLM compatibility", () => {
  test("detects an ownership-marked listing and preserves existing capability fallbacks", async () => {
    const calls = mockServer({
      [`${VLLM}/v1/models`]: () => json(VLLM_LISTING, { headers: { Server: "uvicorn" } }),
    })

    const result = await probe(VLLM)

    expect(result).toEqual({
      kind: "vllm",
      models: [
        { id: "example-org/text-chat", context: 8192, toolcall: true, vision: false },
        { id: "example-org/vision-vl-model", context: 32768, toolcall: true, vision: true },
        // No max_model_len: the probe reports 0 and the shared model builder
        // later applies its default. The adapter does not filter this
        // embedding-style entry or infer its capabilities; see the report.
        { id: "example-org/embedding-style-model", context: 0, toolcall: true, vision: false },
      ],
    })
    // One listing for detection, one for inventory.
    expect(calls.filter((call) => call.url === `${VLLM}/v1/models`)).toHaveLength(2)
  })

  test("sends the target key on both detection and inventory requests", async () => {
    const calls = mockServer({
      [`${VLLM}/v1/models`]: requireBearer("test-key", () =>
        json(VLLM_LISTING, { headers: { Server: "uvicorn" } }),
      ),
    })

    const result = await probe(VLLM, "vllm", { apiKey: "test-key" })

    expect(result.kind).toBe("vllm")
    expect(result.models).toHaveLength(3)
    expect(calls).toHaveLength(2)
    expect(onlyBearer(calls, "test-key")).toBe(true)
  })

  test("falls back safely when optional listing metadata is absent", async () => {
    mockServer({
      [`${VLLM}/v1/models`]: () =>
        json(
          { data: [{ id: "plain", owned_by: "vllm", max_model_len: null }, { id: "also-plain" }] },
          { headers: { Server: "uvicorn" } },
        ),
    })

    const result = await probe(VLLM, "vllm")

    expect(result.models).toEqual([
      { id: "plain", context: 0, toolcall: true, vision: false },
      { id: "also-plain", context: 0, toolcall: true, vision: false },
    ])
  })

  test("recognizes an explicitly configured empty vLLM inventory without claiming generic empty uvicorn catalogs", async () => {
    mockServer({
      [`${VLLM}/v1/models`]: () => json({ object: "list", data: [] }, { headers: { Server: "uvicorn" } }),
    })

    // No entry carries an ownership marker, so an empty FastAPI catalog stays
    // generic instead of being classified as vLLM.
    await expect(probe(VLLM)).resolves.toEqual({ kind: "openai", models: [] })
    await expect(probe(VLLM, "vllm")).resolves.toEqual({ kind: "vllm", models: [] })
    mockServer({ [`${VLLM}/v1/models`]: () => json({ data: [] }) })
    await expect(probe(VLLM, "vllm")).resolves.toEqual({ kind: "vllm", models: [] })
  })

  test("reports a failed inventory request after detection succeeds", async () => {
    let listings = 0
    mockServer({
      [`${VLLM}/v1/models`]: () => {
        listings += 1
        return listings === 1
          ? json(VLLM_LISTING, { headers: { Server: "uvicorn" } })
          : new Response(null, { status: 503 })
      },
    })

    await expect(probe(VLLM, "vllm")).rejects.toThrow("vLLM probe failed: 503")
  })

  test("rejects a malformed listing instead of treating it as empty", async () => {
    let listings = 0
    mockServer({
      [`${VLLM}/v1/models`]: () => {
        listings += 1
        return listings === 1
          ? json(VLLM_LISTING, { headers: { Server: "uvicorn" } })
          : json({ data: "not-an-array" }, { headers: { Server: "uvicorn" } })
      },
    })

    await expect(probe(VLLM, "vllm")).rejects.toThrow("vLLM probe failed: invalid response")
  })

  test("detects vLLM by ownership when a proxy removes the Server header", async () => {
    // The vLLM model API does not promise a Server header. Reverse proxies can
    // strip it, but the model ownership marker remains.
    const calls = mockServer({
      [`${VLLM}/v1/models`]: () => json(VLLM_LISTING),
    })

    const result = await probe(VLLM, "vllm")

    expect(result.kind).toBe("vllm")
    expect(result.models.map((model) => model.id)).toEqual([
      "example-org/text-chat",
      "example-org/vision-vl-model",
      "example-org/embedding-style-model",
    ])
    expect(calls).toHaveLength(2)
  })

  test("keeps detecting vLLM after the Server header disappears", async () => {
    let listings = 0
    mockServer({
      [`${VLLM}/v1/models`]: () => {
        listings += 1
        return listings <= 2
          ? json(VLLM_LISTING, { headers: { Server: "uvicorn" } })
          : json(VLLM_LISTING)
      },
    })

    // First probe: header plus ownership. Second probe: ownership only.
    await expect(probe(VLLM, "vllm")).resolves.toMatchObject({ kind: "vllm" })
    await expect(probe(VLLM, "vllm")).resolves.toMatchObject({ kind: "vllm" })
  })

  test("accepts the official Rust frontend owner marker", async () => {
    mockServer({
      [`${VLLM}/v1/models`]: () =>
        json({
          object: "list",
          data: [{ id: "rust-model", owned_by: "vllm-frontend-rs", max_model_len: 4096 }],
        }),
    })

    await expect(probe(VLLM, "vllm")).resolves.toEqual({
      kind: "vllm",
      models: [{ id: "rust-model", context: 4096, toolcall: true, vision: false }],
    })
  })

  test("does not classify another uvicorn catalog as vLLM", async () => {
    mockServer({
      [`${VLLM}/v1/models`]: () =>
        json({ data: [{ id: "proxy-model", owned_by: "proxy" }] }, { headers: { Server: "uvicorn" } }),
    })

    await expect(probe(VLLM)).resolves.toMatchObject({ kind: "openai" })
    await expect(probe(VLLM, "vllm")).rejects.toThrow(
      `Expected vllm at ${VLLM} but detected openai`,
    )
  })

  test("filters explicitly non-chat records and honors reported capability flags over defaults", async () => {
    mockServer({
      [`${VLLM}/v1/models`]: () => json({ data: [
        { id: "model-with-vl", owned_by: "vllm", max_model_len: 4096, capabilities: { tools: false, vision: false } },
        { id: "image-chat", owned_by: "vllm", max_model_len: null, context_length: 8192, capabilities: { vision: true } },
        { id: "nonchat", owned_by: "vllm", type: "embedding" },
      ] }),
    })
    await expect(probe(VLLM, "vllm")).resolves.toEqual({ kind: "vllm", models: [
      { id: "model-with-vl", context: 4096, toolcall: false, vision: false },
      { id: "image-chat", context: 8192, toolcall: true, vision: true },
    ] })
  })

  test("does not claim a mixed-ownership catalog as vLLM", async () => {
    mockServer({
      [`${VLLM}/v1/models`]: () => json({ data: [
        { id: "vllm-model", owned_by: "vllm" },
        { id: "another-provider-model", owned_by: "another-provider" },
      ] }),
    })
    await expect(probe(VLLM)).resolves.toMatchObject({ kind: "openai" })
    await expect(probe(VLLM, "vllm")).rejects.toThrow(`Expected vllm at ${VLLM} but detected openai`)
  })

  test("normalizes a target URL that includes /v1 or a trailing slash", async () => {
    const calls = mockServer({
      [`${VLLM}/v1/models`]: () => json(VLLM_LISTING, { headers: { Server: "uvicorn" } }),
    })

    const result = await probe(`${VLLM}/v1/`, "vllm")

    expect(result.kind).toBe("vllm")
    expect(calls.some((call) => call.url.includes("/v1/v1"))).toBe(false)
  })
})

// Exo detects from the owned_by listing, or from a distinctive /state signal
// when that listing is empty. Inventory always comes from /state. Instance
// keys and model ids are opaque strings, and a model is listed only when its
// runner reports RunnerReady as a tagged object. These fixtures use invented
// ids and shard metadata.
const EXO_LISTING = {
  object: "list",
  data: [{ id: "listing-is-not-inventory", object: "model", owned_by: "exo" }],
}

const EXO_MODEL = "example-org/exo-chat-model"

function readyInstance(modelId: string, runnerId = "runner-ready", modelCard?: unknown) {
  return {
    MlxRingInstance: {
      shardAssignments: {
        modelId,
        nodeToRunner: { "node-a": runnerId },
        ...(modelCard === undefined
          ? {}
          : {
              runnerToShard: {
                [runnerId]: { PipelineShardMetadata: { modelCard } },
              },
            }),
      },
    },
  }
}

function exoState() {
  return {
    instances: {
      alpha: readyInstance(EXO_MODEL, "runner-ready", {
        contextLength: 32768,
        capabilities: ["tools", "vision"],
        vision: { encoder: "synthetic" },
      }),
    },
    runners: { "runner-ready": { RunnerReady: { shards: 1 } } },
    // Exo's serialized State always includes a topology snapshot. It is the
    // distinctive signal used only when /v1/models has no entries.
    topology: { nodes: [], connections: {} },
  }
}

describe("Exo compatibility", () => {
  test("detects an exo-owned listing and lists ready state instances", async () => {
    const calls = mockServer({
      [`${EXO}/v1/models`]: () => json(EXO_LISTING),
      [`${EXO}/state`]: () => json(exoState()),
    })

    const result = await probe(EXO)

    expect(result).toEqual({
      kind: "exo",
      models: [{ id: EXO_MODEL, context: 32768, toolcall: true, vision: true }],
    })
    // Inventory comes from /state, not the ids used for detection.
    expect(result.models[0]?.id).not.toBe("listing-is-not-inventory")
    expect(calls.filter((call) => call.url === `${EXO}/state`)).toHaveLength(1)
  })

  test("honors reported capabilities and skips instances without a model or ready runner", async () => {
    mockServer({
      [`${EXO}/v1/models`]: () => json(EXO_LISTING),
      [`${EXO}/state`]: () =>
        json({
          instances: {
            "text-only": readyInstance("text-only-model", "runner-b", {
              contextLength: 4096,
              capabilities: ["tools"],
            }),
            // The vision capability can come from the capability list or the
            // card's vision config, including when the list is empty.
            "vision-empty-capabilities": readyInstance(
              "vision-empty-capabilities-model",
              "runner-c",
              { capabilities: [], vision: { encoder: "synthetic" } },
            ),
            "vision-capability": readyInstance("vision-capability-model", "runner-d", {
              capabilities: ["vision"],
            }),
            // An explicit false flag is not vision support. Preserve a true
            // flag if an older compatibility layer reports one.
            "vision-flag": readyInstance("vision-flag-model", "runner-e", {
              vision: false,
            }),
            "vision-true": readyInstance("vision-true-model", "runner-j", {
              vision: true,
            }),
            // A ready runner with no model card keeps zero/unknown metadata.
            "no-card": readyInstance("no-card-model", "runner-f"),
            "not-ready": readyInstance("not-ready-model", "runner-g"),
            "missing-runner": readyInstance("missing-runner-model", "runner-h"),
            "null-ready": readyInstance("null-ready-model", "runner-i"),
            "no-model": { MlxRingInstance: { shardAssignments: {} } },
          },
          runners: {
            "runner-b": { RunnerReady: {} },
            "runner-c": { RunnerReady: {} },
            "runner-d": { RunnerReady: {} },
            "runner-e": { RunnerReady: {} },
            "runner-j": { RunnerReady: {} },
            "runner-f": { RunnerReady: {} },
            "runner-g": { RunnerIdle: {} },
            // runner-h is intentionally absent.
            "runner-i": { RunnerReady: null },
          },
          topology: { nodes: [], connections: {} },
        }),
    })

    const result = await probe(EXO, "exo")

    expect(result.models).toEqual([
      { id: "text-only-model", context: 4096, toolcall: true, vision: false },
      { id: "vision-empty-capabilities-model", context: 0, toolcall: false, vision: true },
      { id: "vision-capability-model", context: 0, toolcall: false, vision: true },
      { id: "vision-flag-model", context: 0, toolcall: false, vision: false },
      { id: "vision-true-model", context: 0, toolcall: false, vision: true },
      { id: "no-card-model", context: 0, toolcall: false, vision: false },
    ])
  })

  test("sends the target key on both detection and state requests", async () => {
    const calls = mockServer({
      [`${EXO}/v1/models`]: requireBearer("test-key", () => json(EXO_LISTING)),
      [`${EXO}/state`]: requireBearer("test-key", () => json(exoState())),
    })

    const result = await probe(EXO, "exo", { apiKey: "test-key" })

    expect(result.models).toHaveLength(1)
    expect(calls).toHaveLength(2)
    expect(onlyBearer(calls, "test-key")).toBe(true)
  })

  test("sends the target key when using the empty-listing state signal", async () => {
    const calls = mockServer({
      [`${EXO}/v1/models`]: requireBearer("test-key", () => json({ object: "list", data: [] })),
      [`${EXO}/state`]: requireBearer("test-key", () => json(exoState())),
    })

    const result = await probe(EXO, "exo", { apiKey: "test-key" })

    expect(result.kind).toBe("exo")
    // One /state request for detection and one for inventory.
    expect(calls).toHaveLength(3)
    expect(onlyBearer(calls, "test-key")).toBe(true)
  })

  test("accepts an explicitly empty state as an empty inventory", async () => {
    mockServer({
      [`${EXO}/v1/models`]: () => json(EXO_LISTING),
      [`${EXO}/state`]: () => json({ instances: {}, runners: {} }),
    })

    await expect(probe(EXO, "exo")).resolves.toEqual({ kind: "exo", models: [] })
  })

  test("reports a failed state request", async () => {
    mockServer({
      [`${EXO}/v1/models`]: () => json(EXO_LISTING),
      [`${EXO}/state`]: () => new Response(null, { status: 500 }),
    })

    await expect(probe(EXO, "exo")).rejects.toThrow("Exo probe failed: 500")
  })

  test("rejects a malformed state instead of treating it as empty", async () => {
    mockServer({
      [`${EXO}/v1/models`]: () => json(EXO_LISTING),
      [`${EXO}/state`]: () => json({}),
    })
    await expect(probe(EXO, "exo")).rejects.toThrow("Exo probe failed: invalid response")

    mockServer({
      [`${EXO}/v1/models`]: () => json(EXO_LISTING),
      [`${EXO}/state`]: () => json({ instances: { alpha: "not-an-instance" }, runners: {} }),
    })
    await expect(probe(EXO, "exo")).rejects.toThrow("Exo probe failed: invalid response")
  })

  test("detects Exo from a verified state signal when the model listing is empty", async () => {
    const calls = mockServer({
      [`${EXO}/v1/models`]: () => json({ object: "list", data: [] }),
      [`${EXO}/state`]: () => json(exoState()),
    })

    const result = await probe(EXO)

    expect(result.kind).toBe("exo")
    expect(result.models.map((model) => model.id)).toEqual([EXO_MODEL])
    // One /state request for the detection signal, one for inventory.
    expect(calls.filter((call) => call.url === `${EXO}/state`)).toHaveLength(2)
  })

  test("does not accept an empty listing with a state object lacking the Exo signal", async () => {
    mockServer({
      [`${EXO}/v1/models`]: () => json({ object: "list", data: [] }),
      // `instances` and `runners` alone are not enough; Exo's serialized State
      // also carries the topology snapshot used as the signal.
      [`${EXO}/state`]: () => json({ instances: {}, runners: {} }),
    })

    await expect(probe(EXO)).resolves.toEqual({ kind: "openai", models: [] })
    await expect(probe(EXO, "exo")).rejects.toThrow(
      `Expected exo at ${EXO} but detected openai`,
    )
  })

  test("recovers Exo detection when the state endpoint returns", async () => {
    let stateAvailable = false
    mockServer({
      [`${EXO}/v1/models`]: () => json({ object: "list", data: [] }),
      [`${EXO}/state`]: () =>
        stateAvailable ? json(exoState()) : new Response(null, { status: 503 }),
    })

    await expect(probe(EXO)).resolves.toEqual({ kind: "openai", models: [] })

    stateAvailable = true
    const recovered = await probe(EXO)

    expect(recovered.kind).toBe("exo")
    expect(recovered.models.map((model) => model.id)).toEqual([EXO_MODEL])
  })
})

// MLX-VLM exposes a single loaded model through /health. Detection uses only
// the `Server` header; the JSON body is validated during the inventory probe.
const MLX_MODEL = "example-org/mlx-vl-model"

function mlxHealth(body: unknown, server?: string) {
  return json(body, server ? { headers: { Server: server } } : undefined)
}

describe("MLX-VLM compatibility", () => {
  test("detects the MLX-VLM Server header and reports the loaded model", async () => {
    const calls = mockServer({
      [`${MLXVLM}/health`]: () =>
        mlxHealth(
          {
            status: "ok",
            loaded_model: MLX_MODEL,
            loaded_context_size: 8192,
            loaded_tool_parser: "test-parser",
          },
          // Header matching is case-insensitive and substring-based.
          "MLX_VLM/0.5.0",
        ),
    })

    const result = await probe(MLXVLM)

    expect(result).toEqual({
      kind: "mlxvlm",
      models: [{ id: MLX_MODEL, context: 8192, toolcall: true, vision: true }],
    })
    // Auto detection also asks oMLX, which shares /health.
    expect(calls.filter((call) => call.url === `${MLXVLM}/health`).length).toBeGreaterThanOrEqual(2)
  })

  test("keeps optional context and tool metadata optional", async () => {
    mockServer({
      [`${MLXVLM}/health`]: () =>
        mlxHealth(
          {
            status: "ok",
            loaded_model: MLX_MODEL,
            loaded_context_size: null,
            loaded_tool_parser: null,
          },
          "mlx_vlm",
        ),
    })

    const result = await probe(MLXVLM, "mlxvlm")

    expect(result.models).toEqual([{ id: MLX_MODEL, context: 0, toolcall: false, vision: true }])
  })

  test("reports an empty inventory when no model is loaded", async () => {
    mockServer({
      [`${MLXVLM}/health`]: () => mlxHealth({ status: "ok", loaded_model: null }, "mlx_vlm"),
    })

    await expect(probe(MLXVLM, "mlxvlm")).resolves.toEqual({ kind: "mlxvlm", models: [] })
  })

  test("sends the target key on both health requests", async () => {
    const calls = mockServer({
      [`${MLXVLM}/health`]: requireBearer("test-key", () =>
        mlxHealth(
          {
            status: "ok",
            loaded_model: MLX_MODEL,
            loaded_context_size: 4096,
            loaded_tool_parser: "test-parser",
          },
          "mlx_vlm",
        ),
      ),
    })

    const result = await probe(MLXVLM, "mlxvlm", { apiKey: "test-key" })

    expect(result.models).toHaveLength(1)
    expect(calls).toHaveLength(2)
    expect(onlyBearer(calls, "test-key")).toBe(true)
  })

  test("reports a health failure after detection succeeds", async () => {
    let healths = 0
    mockServer({
      [`${MLXVLM}/health`]: () => {
        healths += 1
        return healths === 1
          ? mlxHealth({ status: "ok", loaded_model: MLX_MODEL }, "mlx_vlm")
          : new Response(null, { status: 503 })
      },
    })

    await expect(probe(MLXVLM, "mlxvlm")).rejects.toThrow(
      "MLX-VLM probe failed: health endpoint unavailable",
    )
  })

  test("rejects malformed health metadata instead of guessing capabilities", async () => {
    let healths = 0
    mockServer({
      [`${MLXVLM}/health`]: () => {
        healths += 1
        return healths === 1
          ? mlxHealth({ status: "ok", loaded_model: MLX_MODEL }, "mlx_vlm")
          : mlxHealth(
              { status: "ok", loaded_model: MLX_MODEL, loaded_context_size: "not-a-number" },
              "mlx_vlm",
            )
      },
    })

    await expect(probe(MLXVLM, "mlxvlm")).rejects.toThrow()
  })

  test("does not claim a server without the MLX-VLM header", async () => {
    mockServer({
      [`${MLXVLM}/health`]: () => mlxHealth({ status: "ok", loaded_model: MLX_MODEL }),
    })

    await expect(probe(MLXVLM)).rejects.toThrow("No supported local provider detected")
  })
})

// Shared representation: each adapter's model id is kept verbatim under the
// target prefix, and the per-model routing settings point at that adapter's
// base URL with the target's key. This is the identity/routing contract the
// v2 provider relies on.
type RoutedModel = {
  id: string
  modelID: string
  providerID: string
  name: string
  capabilities: { tools: boolean; input: string[]; output: string[] }
  settings?: { baseURL: string; apiKey?: string }
}

describe("adapter model identity and routing", () => {
  test("prefixes model ids per target and routes each adapter to its own base URL", async () => {
    mockServer({
      [`${VLLM}/v1/models`]: () => json(VLLM_LISTING, { headers: { Server: "uvicorn" } }),
    })
    const vllm = await probe(VLLM, "vllm")
    const vllmModel = buildModels("box", VLLM, [vllm.models[0]!], "test-key")[0] as unknown as RoutedModel

    expect(vllmModel).toMatchObject({
      id: "box/example-org/text-chat",
      modelID: "example-org/text-chat",
      providerID: "local",
      name: "example-org/text-chat (box)",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      settings: { baseURL: `${VLLM}/v1`, apiKey: "test-key" },
    })

    mockServer({
      [`${EXO}/v1/models`]: () => json(EXO_LISTING),
      [`${EXO}/state`]: () => json(exoState()),
    })
    const exo = await probe(EXO, "exo")
    const exoModel = buildModels("box", EXO, exo.models, "test-key")[0] as unknown as RoutedModel

    expect(exoModel).toMatchObject({
      id: `box/${EXO_MODEL}`,
      modelID: EXO_MODEL,
      providerID: "local",
      name: `${EXO_MODEL} (box)`,
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      settings: { baseURL: `${EXO}/v1`, apiKey: "test-key" },
    })

    mockServer({
      [`${MLXVLM}/health`]: () =>
        mlxHealth({ status: "ok", loaded_model: MLX_MODEL, loaded_tool_parser: "test-parser" }, "mlx_vlm"),
    })
    const mlx = await probe(MLXVLM, "mlxvlm")
    const mlxModel = buildModels("box", MLXVLM, mlx.models, "test-key")[0] as unknown as RoutedModel

    expect(mlxModel).toMatchObject({
      id: `box/${MLX_MODEL}`,
      modelID: MLX_MODEL,
      providerID: "local",
      name: `${MLX_MODEL} (box)`,
      capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      settings: { baseURL: `${MLXVLM}/v1`, apiKey: "test-key" },
    })
  })
})
