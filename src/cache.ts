import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

import type { LocalModel } from "./types"

// A remembered observation. Fields may be absent when a live probe did not
// report them; an explicit false is stored as false, never as absence.
type Seen = {
  context?: number
  toolcall?: boolean
  vision?: boolean
}

// Server URL -> model ID -> what the running server last reported.
export type ModelCache = Record<string, Record<string, Seen>>

function cachePath() {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "opencode-local-provider", "models.json")
}

function finiteContext(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isSeen(value: unknown): value is Seen {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  let known = false
  if ("context" in item) {
    if (!finiteContext(item.context)) return false
    known = true
  }
  if ("toolcall" in item) {
    if (typeof item.toolcall !== "boolean") return false
    known = true
  }
  if ("vision" in item) {
    if (typeof item.vision !== "boolean") return false
    known = true
  }
  return known
}

function isBucket(value: unknown): value is Record<string, Seen> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export async function loadModelCache(): Promise<ModelCache> {
  try {
    const data = JSON.parse(await readFile(cachePath(), "utf8"))
    return data && typeof data === "object" && !Array.isArray(data) ? (data as ModelCache) : {}
  } catch {
    return {}
  }
}

export async function saveModelCache(cache: ModelCache) {
  const file = cachePath()
  // Unique per attempt: concurrent writers must never share a temp path.
  // Renames stay atomic, but this deliberately does not merge concurrent
  // writes across processes (last writer wins).
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(temp, JSON.stringify(cache, null, 2) + "\n")
    await rename(temp, file)
  } catch {
    // Only the temp file this attempt created is removed.
    await unlink(temp).catch(() => {})
  }
}

// llama-swap only reports a model's context size while the model is loaded.
// Record what loaded models report, and give models that are swapped out the
// values they had last time instead of the defaults. Explicit values from the
// current listing/runtime win; only unknown fields fall back to memory.
export function rememberModels(cache: ModelCache, url: string, models: LocalModel[]) {
  let changed = false
  const rawBucket = (cache as Record<string, unknown>)[url]
  let bucket = isBucket(rawBucket) ? rawBucket : undefined

  const next = models.map((model) => {
    const raw = bucket?.[model.id]
    const seen = isSeen(raw) ? raw : undefined

    if (model.live) {
      const evidence = model.reported ?? {}
      const entry: Seen = {}
      const context = model.liveContext !== false && finiteContext(model.context) && model.context > 0
        ? model.context
        : seen?.context
      if (context !== undefined) entry.context = context
      const toolcall = evidence.toolcall ?? seen?.toolcall
      if (toolcall !== undefined) entry.toolcall = toolcall
      const vision = evidence.vision ?? seen?.vision
      if (vision !== undefined) entry.vision = vision
      if (!isSeen(entry)) return model

      const same =
        seen !== undefined &&
        seen.context === entry.context &&
        seen.toolcall === entry.toolcall &&
        seen.vision === entry.vision
      if (!same || !bucket) {
        bucket = { ...bucket, [model.id]: entry }
        cache[url] = bucket
        changed = true
      }
      return {
        ...model,
        context: finiteContext(model.context) && model.context > 0 ? model.context : (entry.context ?? model.context),
        toolcall: evidence.toolcall ?? entry.toolcall ?? model.toolcall,
        vision: evidence.vision ?? entry.vision ?? model.vision,
      }
    }

    if (!seen) return model
    return {
      ...model,
      context: finiteContext(model.context) && model.context > 0 ? model.context : (seen.context ?? model.context),
      toolcall: model.reported?.toolcall ?? seen.toolcall ?? model.toolcall,
      vision: model.reported?.vision ?? seen.vision ?? model.vision,
    }
  })

  return { models: next, changed }
}

// Setup/plugin-instance-local capability memory for authenticated targets.
// Values never reach storage/logs; the key is only a Map key in memory.
export function capabilityMemoryKey(target: string, url: string, apiKey: string) {
  return `${target}\u0000${url}\u0000${apiKey}`
}

export function capabilityMemoryCache(memory: Map<string, ModelCache>, key: string): ModelCache {
  const existing = memory.get(key)
  if (existing) return existing
  const created: ModelCache = {}
  memory.set(key, created)
  return created
}

export function pruneCapabilityMemory(memory: Map<string, ModelCache>, active: Set<string>) {
  for (const key of memory.keys()) {
    if (!active.has(key)) memory.delete(key)
  }
}
