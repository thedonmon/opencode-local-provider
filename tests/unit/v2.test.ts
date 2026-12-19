import { afterEach, describe, expect, mock, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"

import { LOCAL_PROVIDER_INTEGRATION_ID } from "../../src/constants"
import { supportedProviderDefaultURLs } from "../../src/providers"
import { LocalProviderPluginV2 } from "../../src/v2"

type Added = { info: { id: string; package: string; integrationID?: string }; models: { id: string; modelID: string; settings?: Record<string, unknown> }[] }
type OAuthRegistration = {
  method: { id: string; type: string }
  authorize: (answer: Record<string, unknown>) => Promise<{ mode: string; callback: Promise<unknown> }>
  label?: (credential: unknown) => string | undefined
}

// A server with one model that only answers requests carrying `key`.
function keyedServer(origin: string, key: string) {
  return mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (!url.startsWith(origin)) return new Response(null, { status: 404 })
    if (new Headers(init?.headers).get("Authorization") !== `Bearer ${key}`) return new Response(null, { status: 401 })
    if (url === `${origin}/v1/models`) return Response.json({ object: "list", data: [{ id: "qwen", object: "model" }] })
    return new Response(null, { status: 404 })
  }) as unknown as typeof fetch
}

// Just enough of the v2 host for setup: transforms run against recording
// editors, and saved credentials come back as the integration's connections.
async function start(options: Record<string, unknown>, credentials: unknown[] = []) {
  const added: Added[] = []
  const oauth: OAuthRegistration[] = []
  const store = new Map<string, unknown>()
  const ctx = {
    options,
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => void store.set(key, value),
    },
    provider: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({ get: () => undefined, add: (input: Added) => added.push(input) })
      },
      reload: async () => {},
    },
    integration: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({
          update: () => {},
          method: { update: (input: OAuthRegistration) => oauth.push(input) },
        })
      },
      get: async () => ({
        data: { connections: credentials.map((_, i) => ({ type: "credential", id: String(i), method: "oauth" })) },
      }),
      connection: { resolve: async (connection: { id: string }) => credentials[Number(connection.id)] },
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise((resolve) => signal.addEventListener("abort", resolve))
        },
      }),
    },
  } as unknown as Plugin.Context
  const cleanup = (await LocalProviderPluginV2.setup(ctx)) as () => void
  return { added, oauth, cleanup }
}

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("v2 plugin", () => {
  test("gives each model its own target's URL and key", async () => {
    globalThis.fetch = keyedServer("https://box.example.com", "secret")
    const { added, cleanup } = await start({
      includeDefaults: false,
      targets: { box: { url: "https://box.example.com", apiKey: "secret" } },
    })
    cleanup()

    expect(added).toHaveLength(1)
    expect(added[0]!.info.id).toBe("local")
    // A credential saved under the `local` integration (v1's empty key, after
    // migration) would replace every model's key, so the provider must not use it.
    expect(added[0]!.info.integrationID).toBe(LOCAL_PROVIDER_INTEGRATION_ID)
    expect(added[0]!.models.map((model) => [model.id, model.modelID, model.settings])).toEqual([
      ["box/qwen", "qwen", { baseURL: "https://box.example.com/v1", apiKey: "secret" }],
    ])
  })

  test("a target added from /connect is listed after it is saved", async () => {
    globalThis.fetch = keyedServer("https://studio.example.com", "studio-key")
    const first = await start({ includeDefaults: false })
    first.cleanup()
    const method = first.oauth.find((item) => item.method.type === "oauth")!

    await expect(
      method.authorize({ target: "studio", baseURL: "https://studio.example.com", apiKey: "wrong" }),
    ).rejects.toThrow("HTTP 401")

    const authorization = await method.authorize({
      target: "studio",
      baseURL: "https://studio.example.com/",
      apiKey: "studio-key",
      models: "loaded",
    })
    expect(authorization.mode).toBe("auto")
    const credential = await authorization.callback
    expect(method.label?.(credential)).toBe("studio")

    // Once saved, the credential comes back as one of the integration's connections.
    const next = await start({ includeDefaults: false }, [credential])
    next.cleanup()
    expect(next.added[0]!.models.map((model) => [model.id, model.settings])).toEqual([
      ["studio/qwen", { baseURL: "https://studio.example.com/v1", apiKey: "studio-key" }],
    ])
  })
})

// ---------------------------------------------------------------------------
// Audit regression coverage for the V2 catalog lifecycle.
//
// These tests drive the real plugin entry points (`setup`, the provider
// transform, the refresh timer callback, the returned teardown) against a
// mock host. Every network route, timer, clock, credential lookup and
// provider API call is owned by the test: unknown fetch routes are closed
// 404s, the refresh interval is captured instead of scheduled, and reload
// replays the transform exactly when it succeeds.
// ---------------------------------------------------------------------------

const timerRestores: Array<() => void> = []
const warningRestores: Array<() => void> = []
const activeHosts: Array<{ cleanup: () => void }> = []

afterEach(() => {
  for (const host of activeHosts.splice(0)) {
    try {
      host.cleanup()
    } catch {}
  }
  while (timerRestores.length) timerRestores.pop()!()
  while (warningRestores.length) warningRestores.pop()!()
})

type FakeTimer = { callback: () => unknown; cleared: boolean }

// v2.ts only hands the handle back to clearInterval, so a recording object is
// a faithful stand-in for whatever setInterval would return. Date.now is
// frozen so inventory age is controlled without waiting.
function installFakeTimers() {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const realNow = Date.now
  const timers: FakeTimer[] = []
  let now = Date.UTC(2026, 0, 1)
  globalThis.setInterval = ((callback: () => unknown) => {
    const timer: FakeTimer = { callback, cleared: false }
    timers.push(timer)
    return timer
  }) as unknown as typeof setInterval
  globalThis.clearInterval = ((handle: FakeTimer) => {
    handle.cleared = true
  }) as unknown as typeof clearInterval
  Date.now = () => now
  timerRestores.push(() => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
    Date.now = realNow
  })
  return {
    timers,
    advance(ms: number) {
      now += ms
    },
  }
}

function captureWarnings() {
  const warnings: string[] = []
  const realWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(" "))
  }
  warningRestores.push(() => {
    console.warn = realWarn
  })
  return warnings
}

// The interval callback is `refresh`, which returns the promise for the whole
// probe/publish cycle, so awaiting it is deterministic and needs no sleeps.
function triggerRefresh(timers: FakeTimer[]) {
  const timer = timers[0]
  if (!timer) throw new Error("plugin did not schedule a refresh timer")
  if (timer.cleared) throw new Error("refresh timer was already cleared")
  return timer.callback() as Promise<void>
}

// Flush promise continuations without timers. Bounded so a regression cannot
// hang the suite: a sequential probe simply never lets the predicate pass.
async function flushUntil(predicate: () => boolean, turns = 200) {
  for (let turn = 0; turn < turns; turn += 1) {
    if (predicate()) return true
    await Promise.resolve()
  }
  return predicate()
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function listing(models: string[]) {
  return Response.json({ object: "list", data: models.map((id) => ({ id, object: "model" })) })
}

// A single synthetic origin serving exactly one route, /v1/models. Anything
// else is an explicit closed failure and is recorded for assertions.
function catalogServer(origin: string, initial: string[]) {
  let mode: "ok" | "fail" | "hang" = "ok"
  let models = initial
  let hanging: Deferred<Response> | undefined
  let requestWaiters: Array<() => void> = []
  const calls: string[] = []
  const unexpected: string[] = []
  const fetchMock = mock(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url !== `${origin}/v1/models`) {
      unexpected.push(url)
      return new Response(null, { status: 404 })
    }
    calls.push(url)
    const waiters = requestWaiters
    requestWaiters = []
    for (const notify of waiters) notify()
    if (mode === "fail") return new Response(null, { status: 503 })
    if (mode === "hang") {
      hanging = deferred<Response>()
      return hanging.promise
    }
    return listing(models)
  })
  return {
    origin,
    fetch: fetchMock as unknown as typeof fetch,
    calls,
    unexpected,
    setModels(next: string[]) {
      models = next
    },
    fail() {
      mode = "fail"
    },
    succeed() {
      mode = "ok"
    },
    hang() {
      mode = "hang"
    },
    nextRequest() {
      return new Promise<void>((resolve) => requestWaiters.push(resolve))
    },
    release(response: Response) {
      const holder = hanging
      hanging = undefined
      mode = "ok"
      if (!holder) throw new Error("no hanging request to release")
      holder.resolve(response)
    },
  }
}

// Dispatch by synthetic origin, so a test can run two independent servers.
function combine(...servers: Array<ReturnType<typeof catalogServer>>) {
  const fetchMock = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const server = servers.find((item) => url.startsWith(item.origin))
    if (!server) return new Response(null, { status: 404 })
    return server.fetch(url, init)
  })
  return fetchMock as unknown as typeof fetch
}

function credential(target: string, url: string, apiKey = "") {
  return {
    type: "oauth",
    methodID: "target",
    access: apiKey,
    refresh: "",
    expires: 0,
    // Saving a kind skips detection, keeping the mock to a single route.
    metadata: { target, url, kind: "openai" },
  }
}

type SavedConnection = { id: string; credential: unknown }

function recordingEditor(host: { added: Added[] }) {
  return {
    get: () => undefined,
    add: (input: Added) => host.added.push(input),
    update: () => {},
    models: { set: () => {} },
  }
}

type HostSeed = { cache?: unknown; failCacheRead?: boolean; failCacheWrite?: boolean; integrationRegisteredAtStart?: boolean }

// A minimal v2 host whose every I/O decision is controllable by the test.
// `broken` makes individual `connection.resolve` calls reject;
// `integrationDown` makes the whole saved-target lookup reject. Both are
// failures that carry no information about whether a target still exists.
async function startHost(
  options: Record<string, unknown>,
  credentials: unknown[] = [],
  brokenAtStart: string[] = [],
  seed: HostSeed = {},
) {
  const store = new Map<string, unknown>()
  if ("cache" in seed) store.set("models", seed.cache)
  const host = {
    options,
    savedConnections: credentials.map((value, index) => ({ id: String(index), credential: value })) as SavedConnection[],
    integrationDown: false,
    integrationRegistered: seed.integrationRegisteredAtStart ?? true,
    integrationLookups: [] as boolean[],
    integrationRegistrations: 0,
    broken: new Set<string>(brokenAtStart),
    failCacheRead: seed.failCacheRead === true,
    failCacheWrite: seed.failCacheWrite === true,
    store,
    transforms: [] as Array<(editor: unknown) => void>,
    added: [] as Added[],
    reloadCalls: 0,
    reloadFailures: 0,
    // What the transform reported at each reload call, and what the host
    // displays after successful reloads only.
    attempts: [] as string[][],
    displayed: [] as string[],
    cleanup: () => {},
  }
  const ctx = {
    options,
    storage: {
      get: async (key: string) => {
        if (host.failCacheRead) throw new Error("cache read unavailable")
        return store.get(key)
      },
      set: async (key: string, value: unknown) => {
        if (host.failCacheWrite) throw new Error("cache write unavailable")
        store.set(key, value)
      },
    },
    provider: {
      transform: async (fn: (editor: unknown) => void) => {
        host.transforms.push(fn)
        fn(recordingEditor(host))
      },
      reload: async () => {
        host.reloadCalls += 1
        // The host replays the synchronous transform during reload, before
        // the reload can succeed or fail.
        const replayed = publishedModels(host)
        host.attempts.push(replayed)
        if (host.reloadFailures > 0) {
          host.reloadFailures -= 1
          throw new Error("provider reload failed")
        }
        host.displayed = replayed
      },
    },
    integration: {
      transform: async (fn: (editor: unknown) => void) => {
        fn({ update: () => {}, method: { update: () => {} } })
        host.integrationRegistered = true
        host.integrationRegistrations += 1
      },
      get: async () => {
        host.integrationLookups.push(host.integrationRegistered)
        if (!host.integrationRegistered) throw new Error("Integration not found: local-targets")
        if (host.integrationDown) throw new Error("integration lookup unavailable")
        return {
          data: {
            connections: host.savedConnections.map((item) => ({
              type: "credential",
              id: item.id,
              method: "oauth",
            })),
          },
        }
      },
      connection: {
        resolve: async (connection: { id: string }) => {
          if (host.broken.has(connection.id)) throw new Error("credential lookup unavailable")
          return host.savedConnections.find((item) => item.id === connection.id)?.credential
        },
      },
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            if (signal.aborted) return resolve()
            signal.addEventListener("abort", () => resolve(), { once: true })
          })
        },
      }),
    },
  }
  host.cleanup = (await LocalProviderPluginV2.setup(ctx as unknown as Plugin.Context)) as () => void
  host.displayed = publishedModels(host)
  activeHosts.push(host)
  return host
}

// Replaying the registered provider transform is what the host does after a
// successful reload, so it reads the models the plugin would publish now.
type PublishedModel = {
  id: string
  limit?: { context?: number }
  capabilities?: { tools?: boolean; input?: string[] }
  settings?: Record<string, unknown>
}

function publishedCatalog(host: { transforms: Array<(editor: unknown) => void> }) {
  const transform = host.transforms[0]
  if (!transform) throw new Error("plugin did not register a provider transform")
  let models: PublishedModel[] = []
  transform({
    get: () => undefined,
    add: (input: { models?: PublishedModel[] }) => {
      models = input.models ?? []
    },
    update: () => {},
    models: {
      set: (_id: string, value: PublishedModel[]) => {
        models = value
      },
    },
  })
  return models
}

function publishedModels(host: { transforms: Array<(editor: unknown) => void> }) {
  return publishedCatalog(host)
    .map((model) => model.id)
    .sort()
}

const ALPHA = "http://audit-alpha.invalid:8100"
const PAIR = "http://audit-pair.invalid:8101"
const STUDIO = "http://audit-studio.invalid:8102"
const SWAP = "http://audit-swap.invalid:8103"

describe("v2 catalog lifecycle (audit regressions)", () => {
  // Defect 1: a failed probe is not the same as an empty listing or a
  // removed target; the last successful per-target inventory stands in.
  test("audit: a transient probe failure keeps the target's last successful models", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost({
      includeDefaults: false,
      targets: { alpha: { url: ALPHA, kind: "openai" } },
    })
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    server.fail()
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual(["alpha/model-a"])
    expect(host.displayed).toEqual(["alpha/model-a"])
    expect(server.unexpected).toEqual([])
    host.cleanup()
  })

  // Guard for the fix: empty success is authoritative and must still clear.
  test("audit: an authoritative empty listing still removes a target's models", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost({
      includeDefaults: false,
      targets: { alpha: { url: ALPHA, kind: "openai" } },
    })
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    server.setModels([])
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual([])
    expect(host.displayed).toEqual([])
    expect(host.reloadCalls).toBe(1)
    host.cleanup()
  })

  // Guard for the fix: removal must come from a resolved target list, not from
  // a lookup or probe failure.
  test("audit: removing a saved target still removes its models", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = server.fetch
    const host = await startHost({ includeDefaults: false }, [credential("studio", STUDIO)])
    expect(publishedModels(host)).toEqual(["studio/model-s"])

    host.savedConnections = []
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual([])
    expect(host.reloadCalls).toBe(1)
    host.cleanup()
  })

  // Defect 2a: an unavailable integration lookup must not look like every
  // saved target having been deleted.
  test("audit: an integration lookup failure keeps saved targets", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = server.fetch
    const host = await startHost({ includeDefaults: false }, [credential("studio", STUDIO)])
    expect(publishedModels(host)).toEqual(["studio/model-s"])

    host.integrationDown = true
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual(["studio/model-s"])
    host.cleanup()
  })

  // Defect 2b: one credential that cannot be resolved must not block every
  // other target, and its target keeps its last known catalog.
  test("audit: one unresolvable credential does not block the other targets", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(PAIR, ["model-x"])
    globalThis.fetch = server.fetch
    const host = await startHost({ includeDefaults: false }, [
      credential("studio", PAIR),
      credential("lab", PAIR),
    ])
    expect(publishedModels(host)).toEqual(["lab/model-x", "studio/model-x"])

    server.setModels(["model-x", "model-y"])
    host.broken.add("1")
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual(["lab/model-x", "studio/model-x", "studio/model-y"])
    host.cleanup()
  })

  // Defect 2b at startup: with no prior inventory the rejection must not
  // prevent the provider transform or the healthy configured target.
  test("audit: setup survives an unresolvable saved credential", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [credential("studio", STUDIO)],
      ["0"],
    )
    expect(timers.timers).toHaveLength(1)
    expect(publishedModels(host)).toEqual(["alpha/model-a"])
    host.cleanup()
  })

  // Defect 3: failed publication must be retried, and identical discovery
  // after a success must not reload again.
  test("audit: a failed reload is retried when discovery is unchanged", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost({
      includeDefaults: false,
      targets: { alpha: { url: ALPHA, kind: "openai" } },
    })

    server.setModels(["model-a", "model-b"])
    host.reloadFailures = 1
    await triggerRefresh(timers.timers)
    expect(host.reloadCalls).toBe(1)
    expect(host.attempts[0]).toEqual(["alpha/model-a", "alpha/model-b"])
    expect(host.displayed).toEqual(["alpha/model-a"])

    await triggerRefresh(timers.timers)
    expect(host.reloadCalls).toBe(2)
    expect(host.displayed).toEqual(["alpha/model-a", "alpha/model-b"])
    host.cleanup()
  })

  // Defect 4: teardown fences the state and reload, and cleans up the timer.
  test("audit: an in-flight refresh cannot publish after teardown", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost({
      includeDefaults: false,
      targets: { alpha: { url: ALPHA, kind: "openai" } },
    })
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    server.hang()
    const requested = server.nextRequest()
    const inflight = triggerRefresh(timers.timers)
    await requested

    host.cleanup()
    expect(timers.timers[0]!.cleared).toBe(true)
    // The openai probe fetches detection and listing separately; both use the
    // same mock state, so update it before releasing the in-flight request.
    server.setModels(["model-a", "model-b"])
    server.release(listing(["model-a", "model-b"]))
    await inflight

    expect(host.reloadCalls).toBe(0)
    expect(publishedModels(host)).toEqual(["alpha/model-a"])
    expect(host.displayed).toEqual(["alpha/model-a"])
  })

  // Expiry and recovery: retain through five intervals, then drop, then
  // replace immediately when the target answers again.
  test("audit: retained models expire after five intervals and recover immediately", async () => {
    const timers = installFakeTimers()
    const warnings = captureWarnings()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost({
      includeDefaults: false,
      targets: { alpha: { url: ALPHA, kind: "openai" } },
    })
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    server.fail()
    timers.advance(4 * 60_000)
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    timers.advance(61_000)
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual([])
    expect(warnings.some((message) => message.includes("5 minutes"))).toBe(true)

    server.setModels(["model-b"])
    server.succeed()
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-b"])
    expect(host.displayed).toEqual(["alpha/model-b"])
    host.cleanup()
  })

  // A changed URL, kind, includeUnloaded flag or key is a different route;
  // the old listing must not hide a failing new probe.
  test("audit: changed credentials do not inherit the old target's models", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const targets = { alpha: { url: ALPHA, kind: "openai", apiKey: "old-key" } }
    const host = await startHost({ includeDefaults: false, targets })
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    targets.alpha.apiKey = "new-key"
    server.fail()
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual([])
    host.cleanup()
  })

  // An unavailable integration must not stall healthy configured targets.
  test("audit: an unavailable integration keeps refreshing healthy configured targets", async () => {
    const timers = installFakeTimers()
    const alpha = catalogServer(ALPHA, ["model-a"])
    const studio = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = combine(alpha, studio)
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [credential("studio", STUDIO)],
    )
    expect(publishedModels(host)).toEqual(["alpha/model-a", "studio/model-s"])

    host.integrationDown = true
    alpha.setModels(["model-a", "model-a2"])
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual(["alpha/model-a", "alpha/model-a2", "studio/model-s"])
    host.cleanup()
  })

  // Probes must not be serialized: both deferred requests are in flight
  // before either response is released.
  test("audit: target probes run concurrently", async () => {
    const timers = installFakeTimers()
    const alpha = catalogServer(ALPHA, ["model-a"])
    const studio = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = combine(alpha, studio)
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [credential("studio", STUDIO)],
    )
    expect(publishedModels(host)).toEqual(["alpha/model-a", "studio/model-s"])

    const alphaCalls = alpha.calls.length
    const studioCalls = studio.calls.length
    alpha.hang()
    studio.hang()
    const inflight = triggerRefresh(timers.timers)
    const bothStarted = await flushUntil(() => alpha.calls.length > alphaCalls && studio.calls.length > studioCalls)
    if (bothStarted) {
      alpha.release(listing(["model-a"]))
      studio.release(listing(["model-s"]))
      await inflight
    }

    expect(bothStarted).toBe(true)
    expect(host.reloadCalls).toBe(0)
    host.cleanup()
  })

  // A transient llama-swap /running failure must not clear a healthy catalog.
  // The loaded-only probe propagates the failure and the V2 inventory stands.
  test("audit: a transient llama-swap running failure keeps the retained catalog", async () => {
    const timers = installFakeTimers()
    const calls: string[] = []
    let runningHealthy = true
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (url === `${SWAP}/v1/models`) {
        return Response.json({ data: [{ id: "loaded", owned_by: "llama-swap", context_length: 2048 }] })
      }
      if (url === `${SWAP}/running`) {
        return runningHealthy
          ? Response.json({ running: [{ model: "loaded", state: "ready" }] })
          : new Response(null, { status: 503 })
      }
      if (url === `${SWAP}/upstream/loaded/props`) {
        return Response.json({ default_generation_settings: { n_ctx: 4096 } })
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    const host = await startHost({
      includeDefaults: false,
      targets: { swap: { url: SWAP, kind: "llamaswap" } },
    })
    expect(publishedModels(host)).toEqual(["swap/loaded"])
    expect(host.displayed).toEqual(["swap/loaded"])
    const upstreamCalls = calls.filter((url) => url.includes("/upstream/")).length

    runningHealthy = false
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual(["swap/loaded"])
    expect(host.displayed).toEqual(["swap/loaded"])
    expect(host.reloadCalls).toBe(0)
    expect(calls.filter((url) => url.includes("/upstream/")).length).toBe(upstreamCalls)
    host.cleanup()
  })

  // An integration outage blocks saved probes (no unverified credentials and
  // no TTL refresh), while configured targets keep refreshing. The same TTL
  // then expires the retained catalog; a later successful lookup recovers it.
  test("audit: a lookup outage blocks saved probes and expires them on the same TTL", async () => {
    const timers = installFakeTimers()
    const warnings = captureWarnings()
    const alpha = catalogServer(ALPHA, ["model-a"])
    const studio = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = combine(alpha, studio)
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [credential("studio", STUDIO)],
    )
    expect(publishedModels(host)).toEqual(["alpha/model-a", "studio/model-s"])
    const studioCalls = studio.calls.length

    host.integrationDown = true
    studio.setModels(["model-s2"])
    alpha.setModels(["model-a", "model-a2"])
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-a", "alpha/model-a2", "studio/model-s"])
    expect(studio.calls.length).toBe(studioCalls)

    timers.advance(4 * 60_000)
    studio.setModels(["model-s3"])
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-a", "alpha/model-a2", "studio/model-s"])
    expect(studio.calls.length).toBe(studioCalls)

    timers.advance(61_000)
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-a", "alpha/model-a2"])
    expect(studio.calls.length).toBe(studioCalls)
    expect(warnings.some((message) => message.includes("5 minutes"))).toBe(true)

    host.integrationDown = false
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-a", "alpha/model-a2", "studio/model-s3"])
    expect(studio.calls.length).toBeGreaterThan(studioCalls)
    host.cleanup()
  })

  // A known blocked saved target must stay in the configured merge so it still
  // suppresses a built-in default with the same URL. No request may fall
  // through to that endpoint while the credential is unavailable.
  test("audit: a blocked saved target suppresses a same-URL built-in default", async () => {
    const timers = installFakeTimers()
    const origin = supportedProviderDefaultURLs.ollama!
    const server = catalogServer(origin, ["model-d"])
    globalThis.fetch = combine(server)
    const host = await startHost({ includeDefaults: true }, [credential("studio", origin)])
    expect(publishedModels(host)).toEqual(["studio/model-d"])
    const calls = server.calls.length

    host.broken.add("0")
    await triggerRefresh(timers.timers)

    expect(publishedModels(host)).toEqual(["studio/model-d"])
    expect(server.calls.length).toBe(calls)
    expect(server.unexpected).toEqual([])
    host.cleanup()
  })

  // Newest saved connection wins; deleting it hands the target to the older
  // duplicate, and an authoritative empty list removes it.
  test("audit: newest saved connection wins and deletion hands over immediately", async () => {
    const timers = installFakeTimers()
    const newer = catalogServer(STUDIO, ["model-new"])
    const older = catalogServer(PAIR, ["model-old"])
    globalThis.fetch = combine(newer, older)
    const host = await startHost({ includeDefaults: false }, [
      credential("studio", STUDIO),
      credential("studio", PAIR),
    ])
    expect(publishedModels(host)).toEqual(["studio/model-new"])

    host.savedConnections = host.savedConnections.slice(1)
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["studio/model-old"])
    expect(host.displayed).toEqual(["studio/model-old"])

    host.savedConnections = []
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual([])
    expect(host.displayed).toEqual([])
    host.cleanup()
  })

  test("audit: a known older connection blocks fallback when the newer one is removed", async () => {
    const timers = installFakeTimers()
    const newer = catalogServer(STUDIO, ["model-new"])
    const older = catalogServer(PAIR, ["model-old"])
    const fallback = catalogServer(ALPHA, ["model-fallback"])
    globalThis.fetch = combine(newer, older, fallback)
    const host = await startHost(
      { includeDefaults: false, targets: { studio: { url: ALPHA, kind: "openai" } } },
      [credential("studio", STUDIO), credential("studio", PAIR)],
    )
    expect(publishedModels(host)).toEqual(["studio/model-new"])

    host.savedConnections = host.savedConnections.slice(1)
    host.broken.add("1")
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual([])
    expect(fallback.calls).toHaveLength(0)
    expect(older.calls).toHaveLength(0)

    host.broken.delete("1")
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["studio/model-old"])
  })

  test("audit: a changed shared key invalidates retained inventory during a lookup outage", async () => {
    const timers = installFakeTimers()
    const studio = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = studio.fetch
    const host = await startHost(
      { includeDefaults: false, apiKey: "old-key" },
      [credential("studio", STUDIO)],
    )
    expect(publishedModels(host)).toEqual(["studio/model-s"])
    const calls = studio.calls.length

    host.integrationDown = true
    host.options.apiKey = "new-key"
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual([])
    expect(studio.calls.length).toBe(calls)
  })

  // After a failed publication, returning to the last published discovery
  // must still replay the catalog (a reload may have partially applied), and
  // a later identical refresh must not reload again.
  test("audit: a pending publication is replayed when discovery returns to the published state", async () => {
    const timers = installFakeTimers()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost({
      includeDefaults: false,
      targets: { alpha: { url: ALPHA, kind: "openai" } },
    })
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    server.setModels(["model-a", "model-b"])
    host.reloadFailures = 1
    await triggerRefresh(timers.timers)
    expect(host.attempts[0]).toEqual(["alpha/model-a", "alpha/model-b"])
    expect(host.displayed).toEqual(["alpha/model-a"])
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    server.setModels(["model-a"])
    await triggerRefresh(timers.timers)
    expect(host.reloadCalls).toBe(2)
    expect(host.displayed).toEqual(["alpha/model-a"])

    await triggerRefresh(timers.timers)
    expect(host.reloadCalls).toBe(2)
    host.cleanup()
  })

  // A provider-wide key must never reach implicit defaults. With the key
  // configured, only explicit targets are planned, probed and published.
  test("audit: a provider-wide key skips implicit defaults and only reaches explicit targets", async () => {
    const timers = installFakeTimers()
    const warnings = captureWarnings()
    const calls: string[] = []
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (new Headers(init?.headers).get("Authorization") !== "Bearer dummy-shared-key") {
        return new Response(null, { status: 401 })
      }
      if (url === `${ALPHA}/v1/models`) {
        return Response.json({ data: [{ id: "model-a", object: "model" }] })
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    const host = await startHost({
      includeDefaults: true,
      apiKey: "dummy-shared-key",
      targets: { alpha: { url: ALPHA, kind: "openai" } },
    })

    expect(host.added[0]!.models.map((model) => model.id)).toEqual(["alpha/model-a"])
    expect(host.added[0]!.models.every((model) => model.settings?.apiKey === "dummy-shared-key")).toBe(true)
    expect(calls.every((url) => url.startsWith(ALPHA))).toBe(true)
    expect(warnings.some((message) => message.includes("built-in default targets are skipped"))).toBe(true)

    const serverCalls = calls.length
    // Refresh still plans only the explicit target.
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      calls.push(url)
      if (new Headers(init?.headers).get("Authorization") !== "Bearer dummy-shared-key") {
        return new Response(null, { status: 401 })
      }
      if (url === `${ALPHA}/v1/models`) {
        return Response.json({ data: [{ id: "model-a", object: "model" }, { id: "model-b", object: "model" }] })
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-a", "alpha/model-b"])
    expect(calls.slice(serverCalls).every((url) => url.startsWith(ALPHA))).toBe(true)
    host.cleanup()
  })

  test("audit: capability cache read failures do not block setup or refresh", async () => {
    const timers = installFakeTimers()
    const warnings = captureWarnings()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [],
      [],
      { failCacheRead: true },
    )
    expect(publishedModels(host)).toEqual(["alpha/model-a"])

    server.setModels(["model-a", "model-b"])
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual(["alpha/model-a", "alpha/model-b"])
    expect(warnings.some((message) => message.includes("cache read failed"))).toBe(true)
    host.cleanup()
  })

  test("audit: capability cache write failures still publish and recover", async () => {
    const timers = installFakeTimers()
    const warnings = captureWarnings()
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${SWAP}/v1/models`) {
        return Response.json({
          data: [{ id: "loaded", owned_by: "llama-swap", context_length: 2048 }],
        })
      }
      if (url === `${SWAP}/running`) {
        return Response.json({ running: [{ model: "loaded", state: "ready" }] })
      }
      if (url === `${SWAP}/upstream/loaded/props`) {
        return Response.json({ default_generation_settings: { n_ctx: 4096 } })
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    const host = await startHost(
      { includeDefaults: false, targets: { swap: { url: SWAP, kind: "llamaswap" } } },
      [],
      [],
      { failCacheWrite: true },
    )
    expect(publishedModels(host)).toEqual(["swap/loaded"])
    expect(host.store.has("models")).toBe(false)
    expect(warnings.some((message) => message.includes("cache write failed"))).toBe(true)

    host.failCacheWrite = false
    await triggerRefresh(timers.timers)
    const cache = host.store.get("models") as Record<string, Record<string, { context: number }>> | undefined
    expect(cache?.[`${SWAP}/v1`]?.loaded?.context).toBe(4096)
    host.cleanup()
  })

  test("audit: an invalid cache shape is ignored and authoritative removal still publishes", async () => {
    const timers = installFakeTimers()
    const warnings = captureWarnings()
    const server = catalogServer(ALPHA, ["model-a"])
    globalThis.fetch = server.fetch
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [],
      [],
      { cache: [] },
    )
    expect(publishedModels(host)).toEqual(["alpha/model-a"])
    expect(warnings.some((message) => message.includes("invalid shape"))).toBe(true)

    host.failCacheRead = true
    server.setModels([])
    await triggerRefresh(timers.timers)
    expect(publishedModels(host)).toEqual([])
    expect(host.displayed).toEqual([])
    host.cleanup()
  })

  // Authenticated llama-swap targets keep capability observations in the
  // plugin instance, never in storage, and a key change starts clean.
  test("audit: keyed llama-swap capability memory is instance-local and resets on key change", async () => {
    const timers = installFakeTimers()
    let running = true
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${SWAP}/v1/models`) {
        return Response.json({
          data: [{ id: "loaded", owned_by: "llama-swap", context_length: 2048 }],
        })
      }
      if (url === `${SWAP}/running`) {
        return Response.json({ running: running ? [{ model: "loaded", state: "ready" }] : [] })
      }
      if (url === `${SWAP}/upstream/loaded/props`) {
        return Response.json({
          default_generation_settings: { n_ctx: 4096 },
          modalities: { vision: true },
          chat_template_caps: { supports_tools: true },
        })
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    const host = await startHost({
      includeDefaults: false,
      targets: { swap: { url: SWAP, kind: "llamaswap", apiKey: "key-1", includeUnloaded: true } },
    })
    expect(publishedModels(host)).toEqual(["swap/loaded"])
    expect(host.store.has("models")).toBe(false)

    running = false
    await triggerRefresh(timers.timers)
    let model = publishedCatalog(host)[0]!
    // The listing's advertised context wins when present; capability warmth
    // is what this memory preserves.
    expect(model.limit?.context).toBe(2048)
    expect(model.capabilities?.tools).toBe(true)
    expect(model.capabilities?.input).toContain("image")
    expect(host.store.has("models")).toBe(false)

    ;(host.options.targets as Record<string, Record<string, unknown>>).swap!.apiKey = "key-2"
    await triggerRefresh(timers.timers)
    model = publishedCatalog(host)[0]!
    expect(model.limit?.context).toBe(2048)
    expect(model.capabilities?.tools).toBe(false)
    expect(model.capabilities?.input).not.toContain("image")
    expect(host.store.has("models")).toBe(false)
    host.cleanup()
  })

  // A llama-swap observation at one URL must not be applied when auto
  // detection later selects a different backend at the same URL.
  test("audit: llama-swap capability memory is not applied to a different backend", async () => {
    const timers = installFakeTimers()
    let swap = true
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url === `${ALPHA}/v1/models`) {
        return swap
          ? Response.json({ data: [{ id: "m", owned_by: "llama-swap" }] })
          : Response.json({ data: [{ id: "m", object: "model", owned_by: "someone", context_length: 2048 }] })
      }
      if (url === `${ALPHA}/running` && swap) {
        return Response.json({ running: [{ model: "m", state: "ready" }] })
      }
      if (url === `${ALPHA}/upstream/m/props` && swap) {
        return Response.json({ default_generation_settings: { n_ctx: 4096 }, modalities: { vision: true } })
      }
      return new Response(null, { status: 404 })
    }) as unknown as typeof fetch

    const host = await startHost({ includeDefaults: false, targets: { auto: { url: ALPHA } } })
    expect(publishedModels(host)).toEqual(["auto/m"])
    expect(publishedCatalog(host)[0]!.limit?.context).toBe(4096)
    expect(host.store.has("models")).toBe(true)

    swap = false
    await triggerRefresh(timers.timers)
    const model = publishedCatalog(host)[0]!
    expect(model.id).toBe("auto/m")
    expect(model.limit?.context).toBe(2048)
    expect(model.capabilities?.input).not.toContain("image")
    host.cleanup()
  })
})



describe("v2 cold start with saved integration connections", () => {
  test("registers the integration before the first discovery and publishes saved targets immediately", async () => {
    const timers = installFakeTimers()
    const alpha = catalogServer(ALPHA, ["model-a"])
    const studio = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = combine(alpha, studio)
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [credential("studio", STUDIO, "dummy-key")],
      [],
      { integrationRegisteredAtStart: false },
    )

    expect(host.integrationRegistrations).toBe(1)
    expect(host.integrationLookups).toEqual([true])
    expect(host.displayed).toEqual(["alpha/model-a", "studio/model-s"])
    expect(studio.calls.length).toBeGreaterThan(0)

    await triggerRefresh(timers.timers)
    expect(host.integrationLookups).toEqual([true, true])
    expect(host.displayed).toEqual(["alpha/model-a", "studio/model-s"])
    expect(host.reloadCalls).toBe(0)
    expect(studio.unexpected).toEqual([])
    host.cleanup()
  })

  test("preserves initial discovery when the integration already exists", async () => {
    installFakeTimers()
    const studio = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = combine(studio)
    const host = await startHost(
      { includeDefaults: false },
      [credential("studio", STUDIO, "dummy-key")],
      [],
      { integrationRegisteredAtStart: true },
    )

    expect(host.integrationLookups).toEqual([true])
    expect(host.displayed).toEqual(["studio/model-s"])
    expect(host.reloadCalls).toBe(0)
    host.cleanup()
  })

  test("does not probe an initially unresolvable credential and discovers it on recovery", async () => {
    const timers = installFakeTimers()
    const alpha = catalogServer(ALPHA, ["model-a"])
    const studio = catalogServer(STUDIO, ["model-s"])
    globalThis.fetch = combine(alpha, studio)
    const host = await startHost(
      { includeDefaults: false, targets: { alpha: { url: ALPHA, kind: "openai" } } },
      [credential("studio", STUDIO, "dummy-key")],
      ["0"],
      { integrationRegisteredAtStart: false },
    )

    expect(host.integrationLookups).toEqual([true])
    expect(host.displayed).toEqual(["alpha/model-a"])
    expect(studio.calls).toHaveLength(0)

    host.broken.delete("0")
    await triggerRefresh(timers.timers)
    expect(host.displayed).toEqual(["alpha/model-a", "studio/model-s"])
    expect(host.reloadCalls).toBe(1)
    host.cleanup()
  })
})
