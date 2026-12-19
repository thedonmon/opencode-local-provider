import { z } from "zod"
import type { CapabilityEvidence, LocalModel, LocalTarget } from "../types"
import type { ProviderImpl } from "./shared"
import { runtimeInfo } from "./llamacpp"
import { capabilityEvidence, isChatModel, listModels, modelFromListing } from "./openai"

const RunningResponseSchema = z.object({
  running: z
    .array(
      z.object({
        model: z.string(),
        state: z.string().optional(),
      }),
    ),
})

function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}

export async function runningModels(url: string, headers?: Record<string, string>) {
  const res = await fetch(url + "/running", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`llama-swap running status failed: ${res.status}`)
  let body: z.infer<typeof RunningResponseSchema>
  try {
    body = RunningResponseSchema.parse(await res.json())
  } catch {
    // Keep malformed payloads in the unavailable bucket without echoing
    // potentially large or unexpected response bodies.
    throw new Error("llama-swap running status failed: invalid response")
  }
  return new Set(
    body.running
      .filter((item) => !item.state || item.state === "ready")
      .map((item) => item.model),
  )
}

async function detect(url: string, headers?: Record<string, string>) {
  try {
    // llama-swap exposes /v1/models for all configured models regardless of load state.
    // We check owned_by to distinguish it from other OpenAI-compatible proxies.
    const data = await listModels(url, headers)
    return data.some((item) => item.owned_by === "llama-swap")
  } catch {
    return false
  }
}

function withEvidence(model: LocalModel, evidence: CapabilityEvidence): LocalModel {
  return evidence.toolcall !== undefined || evidence.vision !== undefined ? { ...model, reported: evidence } : model
}

async function probe(url: string, headers?: Record<string, string>, target?: LocalTarget): Promise<LocalModel[]> {
  const listed = (await listModels(url, headers)).filter(isChatModel)
  // A successful /running response is authoritative, including an empty list.
  // When it is unavailable, loaded-only discovery must fail instead of
  // publishing an empty catalog; listing everything is still safe when the
  // target explicitly asked for unloaded models.
  let loadedModels: Set<string> | undefined
  try {
    loadedModels = await runningModels(url, headers)
  } catch (e) {
    if (!target?.includeUnloaded) {
      throw new Error(`llama-swap running status unavailable: ${errorMessage(e)}`)
    }
  }
  const models = target?.includeUnloaded ? listed : listed.filter((item) => loadedModels?.has(item.id))

  return Promise.all(
    models.map(async (item) => {
      const evidence = capabilityEvidence(item)
      const model = withEvidence(modelFromListing(item), evidence)
      // Querying /upstream makes llama-swap load the model, so only models
      // confirmed running are asked directly. The rest keep listing metadata,
      // and no upstream call is made when running status is unavailable.
      if (!loadedModels?.has(item.id)) return model
      const running = await runtimeInfo(`${url}/upstream/${item.id}`, headers)
      const context = running.context && running.context > 0 ? running.context : undefined
      if (!context && running.toolcall === undefined && running.vision === undefined) return model
      const reported: CapabilityEvidence = {
        ...evidence,
        ...(running.toolcall !== undefined ? { toolcall: running.toolcall } : {}),
        ...(running.vision !== undefined ? { vision: running.vision } : {}),
      }
      return {
        ...model,
        context: context ?? model.context,
        toolcall: running.toolcall ?? model.toolcall,
        vision: running.vision ?? model.vision,
        live: true,
        ...(context === undefined ? { liveContext: false } : {}),
        ...(reported.toolcall !== undefined || reported.vision !== undefined ? { reported } : {}),
      }
    }),
  )
}

const llamaswap: ProviderImpl = {
  detect,
  probe,
}

export default llamaswap
