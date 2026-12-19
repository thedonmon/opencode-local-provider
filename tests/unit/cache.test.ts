import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { join } from "node:path"

import { rememberModels, saveModelCache, type ModelCache } from "../../src/cache"
import type { LocalModel } from "../../src/types"

function model(overrides: Partial<LocalModel> = {}): LocalModel {
  return { id: "m", context: 0, toolcall: false, vision: false, ...overrides }
}

let temporaryRoot: string | undefined
const originalCacheHome = process.env.XDG_CACHE_HOME

afterEach(async () => {
  if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalCacheHome
  if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true })
  temporaryRoot = undefined
})

describe("capability memory", () => {
  test("explicit current values win over remembered ones", () => {
    const cache: ModelCache = { "http://swap.test": { m: { context: 100, toolcall: true, vision: true } } }

    const explicitFalse = rememberModels(cache, "http://swap.test", [
      model({ reported: { toolcall: false, vision: false } }),
    ]).models[0]!
    expect({
      context: explicitFalse.context,
      toolcall: explicitFalse.toolcall,
      vision: explicitFalse.vision,
    }).toEqual({ context: 100, toolcall: false, vision: false })

    const unknown = rememberModels(cache, "http://swap.test", [model()]).models[0]!
    expect({ context: unknown.context, toolcall: unknown.toolcall, vision: unknown.vision }).toEqual({
      context: 100,
      toolcall: true,
      vision: true,
    })

    const staleFalse: ModelCache = { "http://swap.test": { m: { context: 100, toolcall: false, vision: false } } }
    const explicitTrue = rememberModels(staleFalse, "http://swap.test", [
      model({ reported: { toolcall: true, vision: true } }),
    ]).models[0]!
    expect({ toolcall: explicitTrue.toolcall, vision: explicitTrue.vision }).toEqual({ toolcall: true, vision: true })
  })

  test("a live partial observation replaces only the fields it reported", () => {
    const cache: ModelCache = { "http://swap.test": { m: { context: 100, toolcall: true, vision: false } } }

    rememberModels(cache, "http://swap.test", [
      model({ live: true, context: 50, reported: { toolcall: false } }),
    ])
    expect(cache["http://swap.test"]!.m).toEqual({ context: 50, toolcall: false, vision: false })

    const warm = rememberModels(cache, "http://swap.test", [model()]).models[0]!
    expect({ context: warm.context, toolcall: warm.toolcall, vision: warm.vision }).toEqual({
      context: 50,
      toolcall: false,
      vision: false,
    })
  })

  test("remembers every live model in the first observation for a server", () => {
    const cache: ModelCache = {}
    rememberModels(cache, "http://swap.test", [
      model({ id: "first", live: true, context: 50, reported: { toolcall: true } }),
      model({ id: "second", live: true, context: 100, reported: { vision: true } }),
    ])
    expect(cache["http://swap.test"]).toEqual({
      first: { context: 50, toolcall: true },
      second: { context: 100, vision: true },
    })
  })

  test("live capabilities without measured context keep the prior measured context", () => {
    const cache: ModelCache = { "http://swap.test": { m: { context: 100, toolcall: true, vision: true } } }
    const current = rememberModels(cache, "http://swap.test", [
      model({ context: 0, live: true, liveContext: false, reported: { toolcall: false } }),
    ]).models[0]!
    expect(cache["http://swap.test"]!.m).toEqual({ context: 100, toolcall: false, vision: true })
    expect({ context: current.context, toolcall: current.toolcall, vision: current.vision }).toEqual({
      context: 100,
      toolcall: false,
      vision: true,
    })
  })

  test("legacy entries stay valid and malformed entries are ignored", () => {
    const cache: ModelCache = {
      "http://swap.test": {
        legacy: { context: 4096, toolcall: true, vision: false },
        negative: { context: -1, toolcall: true, vision: true },
        wrong: { context: 10, toolcall: "yes", vision: false } as unknown as ModelCache[string][string],
      },
    }

    const models = rememberModels(cache, "http://swap.test", [
      model({ id: "legacy" }),
      model({ id: "negative" }),
      model({ id: "wrong" }),
    ]).models

    expect({ context: models[0]!.context, toolcall: models[0]!.toolcall, vision: models[0]!.vision }).toEqual({
      context: 4096,
      toolcall: true,
      vision: false,
    })
    expect({ context: models[1]!.context, toolcall: models[1]!.toolcall }).toEqual({ context: 0, toolcall: false })
    expect({ context: models[2]!.context, toolcall: models[2]!.toolcall }).toEqual({ context: 0, toolcall: false })

    const malformedBucket = { "http://swap.test": "not-an-object" } as unknown as ModelCache
    rememberModels(malformedBucket, "http://swap.test", [
      model({ live: true, context: 12, reported: { vision: true } }),
    ])
    expect(malformedBucket["http://swap.test"]).toEqual({ m: { context: 12, vision: true } })
  })
})

describe("file cache writes", () => {
  test("concurrent writes leave one valid file and no temp files", async () => {
    temporaryRoot = await mkdtemp(join(process.cwd(), ".cache-test-"))
    process.env.XDG_CACHE_HOME = temporaryRoot

    const first: ModelCache = { "http://a.test": { a: { context: 1 } } }
    const second: ModelCache = { "http://b.test": { b: { context: 2 } } }
    await Promise.all([saveModelCache(first), saveModelCache(second)])

    const directory = join(temporaryRoot, "opencode-local-provider")
    const saved = JSON.parse(await readFile(join(directory, "models.json"), "utf8"))
    expect([first, second]).toContainEqual(saved)
    const entries = await readdir(directory)
    expect(entries.some((name) => name.endsWith(".tmp"))).toBe(false)
  })

  test("a failed write removes only its own temp file", async () => {
    temporaryRoot = await mkdtemp(join(process.cwd(), ".cache-test-"))
    process.env.XDG_CACHE_HOME = temporaryRoot
    const directory = join(temporaryRoot, "opencode-local-provider")
    await mkdir(directory, { recursive: true })
    // Make the final rename fail without touching user/system locations.
    await mkdir(join(directory, "models.json"))

    await saveModelCache({ "http://a.test": { a: { context: 1 } } })

    expect(await readdir(directory)).toEqual(["models.json"])
  })
})
