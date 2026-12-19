import { z } from "zod"
import type { LocalModel } from "../types"
import type { ProviderImpl } from "./shared"

const ModelCardSchema = z.object({
  contextLength: z.number().optional(),
  capabilities: z.array(z.string()).optional(),
  vision: z.unknown().optional(),
})

const StateInstanceSchema = z.object({
  MlxRingInstance: z
    .object({
      shardAssignments: z
        .object({
          modelId: z.string().optional(),
          nodeToRunner: z.record(z.string(), z.string()).optional(),
          runnerToShard: z
            .record(
              z.string(),
              z.object({
                PipelineShardMetadata: z
                  .object({
                    modelCard: ModelCardSchema.optional(),
                  })
                  .optional(),
              }),
            )
            .optional(),
        })
        .optional(),
    })
    .optional(),
})

// Both mappings are always part of Exo's serialized State. Requiring them
// distinguishes an authoritative empty state from a malformed `{}` payload.
const ExoStateSchema = z.object({
  instances: z.record(z.string(), StateInstanceSchema),
  runners: z.record(
    z.string(),
    z.object({
      RunnerReady: z.unknown().optional(),
    }),
  ),
})

// Exo's State always includes a serialized topology snapshot with `nodes` and
// `connections`. This combination is used only when /v1/models is empty, so a
// generic empty OpenAI-compatible catalog is not mistaken for Exo.
const ExoStateSignalSchema = z.object({
  instances: z.record(z.string(), z.unknown()),
  runners: z.record(z.string(), z.unknown()),
  topology: z.object({
    nodes: z.array(z.string()),
    connections: z.record(z.string(), z.unknown()),
  }),
})

const ModelsResponseSchema = z.object({
  data: z
    .array(z.object({ owned_by: z.string().optional() }))
    .optional(),
})

function isReady(runner: { RunnerReady?: unknown } | undefined) {
  return (
    runner !== undefined &&
    typeof runner.RunnerReady === "object" &&
    runner.RunnerReady !== null
  )
}

function reportsVision(modelCard: z.infer<typeof ModelCardSchema> | undefined) {
  if (modelCard?.capabilities?.includes("vision") === true) return true
  if (modelCard?.vision === true) return true
  return (
    modelCard !== undefined &&
    typeof modelCard.vision === "object" &&
    modelCard.vision !== null
  )
}

async function hasExoStateSignal(url: string, headers?: Record<string, string>) {
  try {
    const res = await fetch(url + "/state", {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return false
    return ExoStateSignalSchema.safeParse(await res.json()).success
  } catch {
    return false
  }
}

async function detect(url: string, headers?: Record<string, string>) {
  try {
    const res = await fetch(url + "/v1/models", {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!res.ok) return false
    const parsed = ModelsResponseSchema.safeParse(await res.json())
    if (!parsed.success) return false
    const data = parsed.data.data
    if (!data) return false
    if (data.length === 0) return hasExoStateSignal(url, headers)
    return data.every((item) => item.owned_by === "exo")
  } catch {
    return false
  }
}

async function probe(url: string, headers?: Record<string, string>): Promise<LocalModel[]> {
  const res = await fetch(url + "/state", {
    headers,
    signal: AbortSignal.timeout(1000),
  })
  if (!res.ok) throw new Error(`Exo probe failed: ${res.status}`)

  let body: z.infer<typeof ExoStateSchema>
  try {
    body = ExoStateSchema.parse(await res.json())
  } catch {
    throw new Error("Exo probe failed: invalid response")
  }

  return Object.values(body.instances).flatMap((entry) => {
    const instance = entry.MlxRingInstance
    const assignments = instance?.shardAssignments
    const modelId = assignments?.modelId
    if (!modelId) return []

    const runnerId = Object.values(assignments.nodeToRunner ?? {})[0]
    if (!runnerId || !isReady(body.runners[runnerId])) return []

    const modelCard =
      assignments.runnerToShard?.[runnerId]?.PipelineShardMetadata?.modelCard
    return [
      {
        id: modelId,
        context: modelCard?.contextLength ?? 0,
        toolcall: modelCard?.capabilities?.includes("tools") ?? false,
        vision: reportsVision(modelCard),
      },
    ]
  })
}

const exo: ProviderImpl = {
  detect,
  probe,
}

export default exo
