import type { LocalModel } from "../types"
import type { ProviderImpl } from "./shared"
import { ModelsResponseSchema, capabilityEvidence, isChatModel, modelFromListing, type ModelItem } from "./openai"

// vLLM's ModelCard defaults `owned_by` to "vllm". Its official Rust frontend
// uses "vllm-frontend-rs". The generic HTTP `Server` header is not part of the
// model API and may be rewritten or omitted by a reverse proxy. An empty
// listing is authoritative for an explicitly configured vLLM target, but has
// no ownership evidence for automatic discovery.
const VLLM_OWNERS = new Set(["vllm", "vllm-frontend-rs"])

async function detect(url: string, headers?: Record<string, string>, options?: { explicit?: boolean }) {
  try {
    const res = await fetch(url + "/v1/models", {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return false
    const parsed = ModelsResponseSchema.safeParse(await res.json())
    if (!parsed.success) return false
    const data = parsed.data.data
    if (!data.length) return options?.explicit === true
    const owners = data.map((item) => item.owned_by).filter((owner) => owner != null && owner !== "")
    return owners.length > 0 && owners.every((owner) => typeof owner === "string" && VLLM_OWNERS.has(owner))
  } catch {
    return false
  }
}

async function probe(url: string, headers?: Record<string, string>): Promise<LocalModel[]> {
  const res = await fetch(url + "/v1/models", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`vLLM probe failed: ${res.status}`)
  let body: { data: ModelItem[] }
  try {
    body = ModelsResponseSchema.parse(await res.json())
  } catch {
    throw new Error("vLLM probe failed: invalid response")
  }

  return body.data.filter(isChatModel).map((item) => {
    const evidence = capabilityEvidence(item)
    const context = typeof item.max_model_len === "number" && item.max_model_len > 0
      ? item.max_model_len
      : modelFromListing(item).context
    return {
      id: item.id,
      context,
      // Retain the existing fallbacks for servers whose cards omit these
      // capabilities, while allowing explicit listing metadata to override them.
      toolcall: evidence.toolcall ?? true,
      vision: evidence.vision ?? item.id.toLowerCase().includes("vl"),
    }
  })
}

const vllm: ProviderImpl = {
  detect,
  probe,
}

export default vllm
