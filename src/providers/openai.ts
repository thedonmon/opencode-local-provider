import { z } from "zod"
import type { CapabilityEvidence, LocalModel } from "../types"
import type { ProviderImpl } from "./shared"

// Servers disagree on where (and whether) they put model metadata in
// /v1/models, so only `id` is required and everything else is read leniently.
const ModelItemSchema = z.object({
  id: z.string(),
  owned_by: z.unknown().optional(),
  name: z.unknown().optional(),
  context_length: z.unknown().optional(),
  context_window: z.unknown().optional(),
  max_context_length: z.unknown().optional(),
  max_model_len: z.unknown().optional(),
  type: z.unknown().optional(),
  model_type: z.unknown().optional(),
  capabilities: z.unknown().optional(),
  supported_parameters: z.unknown().optional(),
  architecture: z.unknown().optional(),
  meta: z.unknown().optional(),
})

export const ModelsResponseSchema = z.object({
  data: z.array(ModelItemSchema),
})

export type ModelItem = z.infer<typeof ModelItemSchema>

function number(value: unknown) {
  return typeof value === "number" && value > 0 ? value : undefined
}

function field(value: unknown, key: string) {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined
}

function strings(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []
}

// Capabilities come as a list (["tools", "vision"]) or a flag map ({ vision: true }).
function capabilityList(value: unknown) {
  if (Array.isArray(value)) return strings(value)
  if (value && typeof value === "object") {
    return Object.entries(value)
      .filter(([, enabled]) => enabled === true)
      .map(([key]) => key)
  }
  return []
}

// Capabilities llama-swap and other OpenAI-compatible listings can report.
const TOOL_CAPABILITIES = new Set(["tools", "tool_use", "function_calling"])

function mergeEvidence(current: boolean | undefined, next: boolean | undefined) {
  if (next === true) return true
  if (next === false) return current === true ? true : false
  return current
}

// Which capability values this listing actually states. Absence is unknown,
// except in enumerated fields (a capability list, supported_parameters or
// input modalities), where omission is an explicit negative.
export function capabilityEvidence(item: ModelItem): CapabilityEvidence {
  const evidence: CapabilityEvidence = {}
  const capabilities = item.capabilities
  if (Array.isArray(capabilities)) {
    const names = strings(capabilities)
    evidence.toolcall = names.some((name) => TOOL_CAPABILITIES.has(name))
    evidence.vision = names.includes("vision")
  } else if (capabilities && typeof capabilities === "object") {
    const map = capabilities as Record<string, unknown>
    const values = [...TOOL_CAPABILITIES].filter((key) => key in map).map((key) => map[key])
    if (values.some((value) => value === true)) evidence.toolcall = true
    else if (values.some((value) => value === false)) evidence.toolcall = false
    if (typeof map.vision === "boolean") evidence.vision = map.vision
  }
  if (Array.isArray(item.supported_parameters)) {
    evidence.toolcall = mergeEvidence(evidence.toolcall, strings(item.supported_parameters).includes("tools"))
  }
  const input = field(item.architecture, "input_modalities")
  if (Array.isArray(input)) {
    evidence.vision = mergeEvidence(evidence.vision, strings(input).includes("image"))
  }
  return evidence
}

export function modelFromListing(item: ModelItem): LocalModel {
  const capabilities = capabilityList(item.capabilities)
  const name = typeof item.name === "string" ? item.name.trim() : ""
  const evidence = capabilityEvidence(item)
  return {
    id: item.id,
    ...(name && name !== item.id ? { name } : {}),
    context:
      number(item.context_length) ??
      number(item.context_window) ??
      number(item.max_context_length) ??
      number(item.max_model_len) ??
      number(field(item.meta, "n_ctx")) ??
      number(field(item.meta, "n_ctx_train")) ??
      0,
    toolcall:
      evidence.toolcall ??
      capabilities.some((item) => ["tools", "tool_use", "function_calling"].includes(item)),
    vision: evidence.vision ?? false,
  }
}

// Explicit non-chat type labels seen in OpenAI-compatible catalogs. Unknown
// labels are kept: many chat servers reuse `type` for unrelated purposes.
// Audio/image labels are only conclusive when no positive chat signal exists.
const NONCHAT_TYPES = new Set([
  "embedding",
  "embeddings",
  "reranker",
  "rerank",
  "speech",
  "tts",
  "transcription",
  "audio",
  "image",
  "image-generation",
])

const EMBEDDING_TYPES = new Set(["embedding", "embeddings"])

const NONCHAT_CAPABILITIES = new Set([
  "reranker",
  "rerank",
  "embedding",
  "embeddings",
  "text_to_speech",
  "speech",
  "transcription",
])

const CHAT_CAPABILITIES = new Set(["chat", "completion"])

function reportedType(item: ModelItem) {
  for (const value of [item.type, item.model_type]) {
    if (typeof value === "string" && value.trim()) return value.trim().toLowerCase()
  }
  return undefined
}

function reportedNonChatType(item: ModelItem) {
  const type = reportedType(item)
  return type !== undefined && NONCHAT_TYPES.has(type)
}

function textModalities(item: ModelItem) {
  const input = strings(field(item.architecture, "input_modalities"))
  const output = strings(field(item.architecture, "output_modalities"))
  return (!input.length || input.includes("text")) && (!output.length || output.includes("text"))
}

// Speech, image, reranker and embedding models show up in /v1/models too, but
// OpenCode can only chat with models that take and return text. Positive
// chat/completion metadata wins over an extra non-chat capability when text
// modalities are compatible; explicit embedding types and embedding-only
// capabilities stay excluded. Models that don't describe themselves are kept;
// an id containing "embed" is not a signal.
export function isChatModel(item: ModelItem) {
  if (!textModalities(item)) return false

  const capabilities = capabilityList(item.capabilities)
  const positiveChat = capabilities.some((name) => CHAT_CAPABILITIES.has(name))
  const type = reportedType(item)
  if (type !== undefined && EMBEDDING_TYPES.has(type)) return false

  const embedding = capabilities.some((name) => name === "embedding" || name === "embeddings")
  if (embedding && !positiveChat) return false
  if (positiveChat) return true

  if (reportedNonChatType(item)) return false
  return !capabilities.some((name) => NONCHAT_CAPABILITIES.has(name))
}

export async function listModels(url: string, headers?: Record<string, string>) {
  const res = await fetch(url + "/v1/models", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`OpenAI-compatible probe failed: ${res.status}`)
  return ModelsResponseSchema.parse(await res.json()).data
}

async function detect(url: string, headers?: Record<string, string>) {
  try {
    await listModels(url, headers)
    return true
  } catch {
    return false
  }
}

async function probe(url: string, headers?: Record<string, string>): Promise<LocalModel[]> {
  return (await listModels(url, headers)).filter(isChatModel).map(modelFromListing)
}

const openai: ProviderImpl = {
  detect,
  probe,
}

export default openai
