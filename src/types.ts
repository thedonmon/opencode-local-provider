// Detection runs in this order. "openai" matches any server with a /v1/models
// listing, so it must stay last.
export const KINDS = ["ollama", "lmstudio", "llamacpp", "vllm", "exo", "llamaswap", "omlx", "mlxvlm", "openai"] as const

export type LocalProviderKind = (typeof KINDS)[number]

// Capability values a probe explicitly observed. An absent field means
// "unknown", not false; only the cache uses this provenance.
export type CapabilityEvidence = {
  toolcall?: boolean
  vision?: boolean
}

export type LocalModel = {
  id: string
  name?: string
  context: number
  toolcall: boolean
  vision: boolean
  // Read from the running server rather than a listing, so it can be
  // remembered for when the model is unloaded.
  live?: boolean
  // False when runtime capability flags were observed without a measured
  // running context. In that case the listing's context is not cached as live.
  liveContext?: boolean
  // Internal provenance for the capability cache. Never persisted.
  reported?: CapabilityEvidence
}

export type LocalTarget = {
  url: string
  kind?: LocalProviderKind
  apiKey?: string
  // List the server's available/downloaded models instead of only loaded
  // ones. Supported by llama-swap, LM Studio, Ollama and oMLX; discovery never
  // loads a model.
  includeUnloaded?: boolean
}
