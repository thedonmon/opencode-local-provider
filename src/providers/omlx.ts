import { z } from "zod"
import type { LocalModel, LocalTarget } from "../types"
import { warnProvider, type ProviderImpl } from "./shared"

const HealthSchema = z.object({
  status: z.string().optional(),
  engine_pool: z
    .object({
      model_count: z.number().optional(),
    })
    .optional(),
})

const StatusResponseSchema = z.object({
  models: z.array(z.unknown()),
})

const ModelItemSchema = z.object({
  id: z.string().min(1),
  // The status endpoint reports both fields for every model. A missing or
  // wrongly typed type/load value is malformed metadata, not authoritative
  // nonchat/empty inventory.
  loaded: z.boolean(),
  model_type: z.string().min(1),
  max_context_window: z.number().optional(),
})

function positive(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

async function detect(url: string, headers?: Record<string, string>) {
  try {
    const res = await fetch(url + "/health", {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return false
    const parsed = HealthSchema.safeParse(await res.json())
    return parsed.success && parsed.data.engine_pool !== undefined
  } catch {
    return false
  }
}

async function probe(
  url: string,
  headers?: Record<string, string>,
  target?: LocalTarget,
): Promise<LocalModel[]> {
  const res = await fetch(url + "/v1/models/status", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`oMLX probe failed: ${res.status}`)

  let body: z.infer<typeof StatusResponseSchema>
  try {
    body = StatusResponseSchema.parse(await res.json())
  } catch {
    throw new Error("oMLX probe failed: invalid response")
  }

  const records: Array<z.infer<typeof ModelItemSchema>> = []
  let invalid = 0
  for (const raw of body.models) {
    const parsed = ModelItemSchema.safeParse(raw)
    if (parsed.success) records.push(parsed.data)
    else invalid += 1
  }
  if (!records.length && invalid) throw new Error("oMLX probe failed: invalid response")
  if (invalid) {
    warnProvider(`oMLX listing skipped ${invalid} invalid model record${invalid === 1 ? "" : "s"}`)
  }

  const loadedOnly = target?.includeUnloaded !== true
  return records
    .filter((model) => model.model_type === "llm" || model.model_type === "vlm")
    .filter((model) => !loadedOnly || model.loaded === true)
    .map((model) => ({
      id: model.id,
      context: positive(model.max_context_window) ?? 0,
      // The status endpoint has no capability field. `true` preserves the
      // long-standing behavior for llm/vlm models; revisit if oMLX exposes an
      // authoritative tools capability.
      toolcall: true,
      vision: model.model_type === "vlm",
    }))
}

const omlx: ProviderImpl = {
  detect,
  probe,
}

export default omlx
