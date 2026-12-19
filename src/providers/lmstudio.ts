import { z } from "zod"
import type { LocalModel, LocalTarget } from "../types"
import { warnProvider, type ProviderImpl } from "./shared"

const GreetingResponseSchema = z.object({
  lmstudio: z.boolean().optional(),
})

// v0 records are validated one by one so one malformed entry cannot hide the
// rest of the inventory. `type` and `state` are required by the v0 schema;
// an unknown but present type is a valid unsupported record and is skipped.
const ModelItemSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  state: z.string().min(1),
  loaded_context_length: z.number().optional(),
  max_context_length: z.number().optional(),
  capabilities: z.array(z.string()).optional(),
})

const ModelsResponseSchema = z.object({
  data: z.array(z.unknown()),
})

function positive(value: number | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

async function detect(url: string, headers?: Record<string, string>) {
  try {
    const res = await fetch(url + "/lmstudio-greeting", {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return false
    const parsed = GreetingResponseSchema.safeParse(await res.json())
    if (!parsed.success) return false
    return parsed.data.lmstudio === true
  } catch {
    return false
  }
}

async function probe(
  url: string,
  headers?: Record<string, string>,
  target?: LocalTarget,
): Promise<LocalModel[]> {
  const res = await fetch(url + "/api/v0/models", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`LM Studio probe failed: ${res.status}`)

  let body: z.infer<typeof ModelsResponseSchema>
  try {
    body = ModelsResponseSchema.parse(await res.json())
  } catch {
    throw new Error("LM Studio probe failed: invalid response")
  }

  const records: Array<z.infer<typeof ModelItemSchema>> = []
  let invalid = 0
  for (const raw of body.data) {
    const parsed = ModelItemSchema.safeParse(raw)
    if (parsed.success) records.push(parsed.data)
    else invalid += 1
  }
  // A valid `data` array with no usable records is authoritative only when
  // every record itself was well formed (e.g. embeddings-only). If records
  // were malformed, the inventory is unavailable rather than empty.
  if (!records.length && invalid) throw new Error("LM Studio probe failed: invalid response")
  if (invalid) {
    warnProvider(`LM Studio listing skipped ${invalid} invalid model record${invalid === 1 ? "" : "s"}`)
  }

  const loadedOnly = target?.includeUnloaded !== true
  return records
    .filter((item) => item.type === "llm" || item.type === "vlm")
    .filter((item) => !loadedOnly || item.state === "loaded")
    .map((item) => ({
      id: item.id,
      // Loaded context is measured; max_context_length is the advertised
      // ceiling for downloaded models. Unknown values fall back downstream.
      context: positive(item.loaded_context_length) ?? positive(item.max_context_length) ?? 0,
      toolcall: item.capabilities?.includes("tool_use") ?? false,
      vision: item.type === "vlm",
    }))
}

const lmstudio: ProviderImpl = {
  detect,
  probe,
}

export default lmstudio
