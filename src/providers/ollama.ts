import { z } from "zod"
import type { LocalModel, LocalTarget } from "../types"
import { warnProvider, type ProviderImpl } from "./shared"

const PsResponseSchema = z.object({
  models: z.array(z.unknown()).optional(),
})

const PsModelSchema = z.object({
  name: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  context_length: z.number().optional(),
})

const TagsResponseSchema = z.object({
  models: z.array(z.unknown()),
})

const TagModelSchema = z.object({
  name: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
})

const ShowResponseSchema = z.object({
  capabilities: z.array(z.string()).optional(),
})

type ShowInfo = z.infer<typeof ShowResponseSchema>
type ModelRef = { id: string; query: string }

function positive(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function identityOf(item: { name?: string; model?: string }): ModelRef | undefined {
  const id = item.name ?? item.model
  const query = item.model ?? item.name
  return id && query ? { id, query } : undefined
}

// Ollama metadata calls are cheap but an installed library can be large, so
// run a small fixed number at a time instead of all at once.
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function worker() {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await fn(items[index]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

async function detect(url: string, headers?: Record<string, string>) {
  try {
    const res = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return false
    return (await res.text()) === "Ollama is running"
  } catch {
    return false
  }
}

// `/api/show` only returns model metadata; it does not load or run the model.
async function show(url: string, model: string, headers?: Record<string, string>): Promise<ShowInfo | undefined> {
  try {
    const res = await fetch(url + "/api/show", {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return undefined
    const parsed = ShowResponseSchema.safeParse(await res.json())
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

function embeddingOnly(capabilities: string[] | undefined) {
  // Unknown capabilities are kept for backwards compatibility.
  return capabilities?.includes("embedding") === true && capabilities.includes("completion") === false
}

function toModel(id: string, context: number, extra: ShowInfo | undefined): LocalModel | undefined {
  if (embeddingOnly(extra?.capabilities)) return undefined
  return {
    id,
    context,
    toolcall: extra?.capabilities?.includes("tools") ?? false,
    vision: extra?.capabilities?.includes("vision") ?? false,
  }
}

// Best effort: all-inventory mode still lists models when loaded state is
// unavailable. Only a positive reported context is used; a model's advertised
// maximum is never treated as a measured loaded context.
async function psContexts(url: string, headers?: Record<string, string>) {
  const contexts = new Map<string, number>()
  try {
    const res = await fetch(url + "/api/ps", {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return contexts
    const parsed = PsResponseSchema.safeParse(await res.json())
    if (!parsed.success) return contexts
    for (const raw of parsed.data.models ?? []) {
      const item = PsModelSchema.safeParse(raw)
      if (!item.success) continue
      const context = positive(item.data.context_length)
      if (context === undefined) continue
      if (item.data.name) contexts.set(item.data.name, context)
      if (item.data.model) contexts.set(item.data.model, context)
    }
  } catch {}
  return contexts
}

async function inventory(url: string, headers?: Record<string, string>): Promise<LocalModel[]> {
  const res = await fetch(url + "/api/tags", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`Ollama probe failed: ${res.status}`)

  let body: z.infer<typeof TagsResponseSchema>
  try {
    body = TagsResponseSchema.parse(await res.json())
  } catch {
    throw new Error("Ollama probe failed: invalid response")
  }

  const tags: ModelRef[] = []
  let invalid = 0
  for (const raw of body.models) {
    const parsed = TagModelSchema.safeParse(raw)
    const ref = parsed.success ? identityOf(parsed.data) : undefined
    if (ref) tags.push(ref)
    else invalid += 1
  }
  if (!tags.length && invalid) throw new Error("Ollama probe failed: invalid response")
  if (invalid) {
    warnProvider(`Ollama listing skipped ${invalid} invalid model record${invalid === 1 ? "" : "s"}`)
  }

  const loaded = await psContexts(url, headers)
  let failures = 0
  const models = await mapLimit(tags, 4, async (tag) => {
    const extra = await show(url, tag.query, headers)
    if (extra === undefined) failures += 1
    return toModel(tag.id, loaded.get(tag.id) ?? loaded.get(tag.query) ?? 0, extra)
  })
  if (failures) {
    warnProvider(
      `Ollama metadata unavailable for ${failures} model${failures === 1 ? "" : "s"}; capability flags may be unknown`,
    )
  }
  return models.filter((model): model is LocalModel => model !== undefined)
}

async function probe(
  url: string,
  headers?: Record<string, string>,
  target?: LocalTarget,
): Promise<LocalModel[]> {
  if (target?.includeUnloaded === true) return inventory(url, headers)

  // Loaded-only mode keeps /api/ps as the source of truth.
  const res = await fetch(url + "/api/ps", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`Ollama probe failed: ${res.status}`)

  let body: z.infer<typeof PsResponseSchema>
  try {
    body = PsResponseSchema.parse(await res.json())
  } catch {
    throw new Error("Ollama probe failed: invalid response")
  }
  if (!body.models) throw new Error("Ollama probe failed: no models field")

  const loaded: Array<{ ref: ModelRef; context: number }> = []
  let invalid = 0
  for (const raw of body.models) {
    const parsed = PsModelSchema.safeParse(raw)
    const ref = parsed.success ? identityOf(parsed.data) : undefined
    if (!ref) {
      invalid += 1
      continue
    }
    loaded.push({
      ref,
      context: positive(parsed.success ? parsed.data.context_length : undefined) ?? 0,
    })
  }
  if (!loaded.length && invalid) throw new Error("Ollama probe failed: invalid response")
  if (invalid) {
    warnProvider(`Ollama listing skipped ${invalid} invalid model record${invalid === 1 ? "" : "s"}`)
  }

  let failures = 0
  // Loaded-only lists are normally small; keep the previously concurrent
  // metadata probes instead of serializing them.
  const models = await Promise.all(
    loaded.map(async (item) => {
      const extra = await show(url, item.ref.query, headers)
      if (extra === undefined) failures += 1
      return toModel(item.ref.id, item.context, extra)
    }),
  )
  if (failures) {
    warnProvider(
      `Ollama metadata unavailable for ${failures} model${failures === 1 ? "" : "s"}; capability flags may be unknown`,
    )
  }
  return models.filter((model): model is LocalModel => model !== undefined)
}

const ollama: ProviderImpl = {
  detect,
  probe,
}

export default ollama
