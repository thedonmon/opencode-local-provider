import type { Credential, Plugin, Provider } from "@opencode/plugin"

import {
  LOCAL_PLUGIN_ID,
  LOCAL_PLUGIN_SERVICE,
  LOCAL_PROVIDER_ID,
  LOCAL_PROVIDER_INTEGRATION_ID,
  LOCAL_PROVIDER_NAME,
  LOCAL_TARGETS_INTEGRATION_ID,
  LOCAL_TARGETS_INTEGRATION_NAME,
  V2_OPENAI_COMPATIBLE_PACKAGE,
} from "./constants"
import { getConfiguredTargets, getProviderApiKey, getProviderTargets, resolveEnv } from "./config"
import { capabilityMemoryCache, capabilityMemoryKey, pruneCapabilityMemory, rememberModels, type ModelCache } from "./cache"
import { buildModels } from "./models"
import { probe } from "./probe"
import { KINDS, type LocalTarget } from "./types"
import { baseURL, trimURL } from "./url"

const TARGET_METHOD_ID = "target"
const CACHE_KEY = "models"
// Loaded models change as servers swap them in and out, so probe again on a
// timer as well as when a target is added or removed.
const REFRESH_INTERVAL = 60_000
// A target that cannot be reached keeps its last listing for five refresh
// intervals. That covers a brief restart without advertising models forever.
const INVENTORY_TTL = REFRESH_INTERVAL * 5

const TARGET_ID_PATTERN = "^[a-z0-9][a-z0-9-_]*$"

// What "Add Custom Target" stores for a target. The target's key is the
// credential's access token, so it is kept with OpenCode's other secrets.
type TargetMetadata = {
  target: string
  url: string
  kind?: LocalTarget["kind"]
  includeUnloaded?: boolean
}

type Models = ReturnType<typeof buildModels>

// Everything that makes two probes interchangeable. A change to any field
// means the old listing belongs to a different configuration and is dropped.
type ProbeIdentity = {
  url: string
  kind: string
  includeUnloaded: boolean
  key: string
}

type InventoryEntry = {
  identity: ProbeIdentity
  models: Models
  lastSuccess: number
  connectionID?: string
}

type SavedTarget = {
  connectionID: string
  target: string
  url: string
  kind?: LocalTarget["kind"]
  apiKey: string
  includeUnloaded: boolean
}

type ChosenTarget = {
  saved: SavedTarget
  resolved: boolean
}

type SavedResolution = {
  resolved: Record<string, LocalTarget>
  connectionIDs: Record<string, string>
  blocked: Map<string, SavedTarget>
}

type PlanEntry = {
  id: string
  target: LocalTarget
  source: "default" | "configured" | "saved"
  // Blocked saved targets keep their last listing but are not probed with a
  // credential that could not be resolved.
  probe: boolean
  connectionID?: string
}

type WarningReason = "failed" | "expired" | "credential"

function errorMessage(e: unknown) {
  return e instanceof Error ? e.message : String(e)
}

function warn(message: string) {
  console.warn(`[${LOCAL_PLUGIN_SERVICE}] ${message}`)
}

function readMetadata(value: unknown): TargetMetadata | undefined {
  if (!value || typeof value !== "object") return
  const item = value as Record<string, unknown>
  if (typeof item.target !== "string" || typeof item.url !== "string" || !item.url) return
  return {
    target: item.target,
    url: item.url,
    ...(typeof item.kind === "string" && KINDS.includes(item.kind as LocalTarget["kind"] & string)
      ? { kind: item.kind as LocalTarget["kind"] }
      : {}),
    ...(item.includeUnloaded === true ? { includeUnloaded: true } : {}),
  }
}

function savedTarget(connectionID: string, meta: TargetMetadata, access: string | undefined): SavedTarget {
  return {
    connectionID,
    target: meta.target,
    url: meta.url,
    ...(meta.kind ? { kind: meta.kind } : {}),
    apiKey: access ?? "",
    includeUnloaded: meta.includeUnloaded === true,
  }
}

function identityOf(target: LocalTarget, apiKey: string): ProbeIdentity {
  return {
    url: baseURL(target.url),
    kind: target.kind ?? "",
    includeUnloaded: target.includeUnloaded === true,
    // The exact effective key, held only in setup-local memory (the built
    // models already carry it for the host). It is never logged or persisted.
    key: apiKey,
  }
}

function sameIdentity(left: ProbeIdentity, right: ProbeIdentity) {
  return (
    left.url === right.url &&
    left.kind === right.kind &&
    left.includeUnloaded === right.includeUnloaded &&
    left.key === right.key
  )
}

export const LocalProviderPluginV2 = {
  id: LOCAL_PLUGIN_ID,
  async setup(ctx) {
    // Targets come from the plugin's own `options` in its `plugins` config
    // entry and from /connect, plus the built-in defaults unless
    // `includeDefaults` is false. The provider-wide key is read per probe
    // cycle, so an options change is picked up without a restart.

    // Setup-local state. Last known listings are retained in memory only; a
    // restart starts empty, which also keeps credentials out of storage.
    const inventory = new Map<string, InventoryEntry>()
    const warned = new Map<string, WarningReason>()
    // Capability memory for authenticated llama-swap targets. Setup-local,
    // never persisted or logged; keyed by target identity and exact key.
    const capabilityMemory = new Map<string, ModelCache>()
    // Remember every known connection, including an older connection hidden
    // by a newer target with the same name. If that newer connection is
    // removed, the older one may still be temporarily unavailable.
    let knownConnections = new Map<string, SavedTarget>()
    // Newest known connection per saved target.
    let chosenTargets = new Map<string, ChosenTarget>()

    function toTarget(saved: SavedTarget): LocalTarget {
      return {
        url: saved.url,
        ...(saved.kind ? { kind: saved.kind } : {}),
        ...(saved.apiKey ? { apiKey: saved.apiKey } : {}),
        ...(saved.includeUnloaded ? { includeUnloaded: true } : {}),
      }
    }

    function resolutionFromChosen(chosen: Map<string, ChosenTarget>): SavedResolution {
      const resolved: Record<string, LocalTarget> = {}
      const connectionIDs: Record<string, string> = {}
      const blocked = new Map<string, SavedTarget>()
      for (const [target, item] of chosen) {
        connectionIDs[target] = item.saved.connectionID
        if (item.resolved) resolved[target] = toTarget(item.saved)
        else blocked.set(target, item.saved)
      }
      return { resolved, connectionIDs, blocked }
    }

    // Without an authoritative list, nothing is known to have been deleted and
    // no credential has been re-verified. Every known saved target is blocked:
    // it keeps its route identity and last listing (within the TTL) but is not
    // probed, so old credentials cannot refresh the TTL.
    function unavailableResolution(chosen: Map<string, ChosenTarget>): SavedResolution {
      const connectionIDs: Record<string, string> = {}
      const blocked = new Map<string, SavedTarget>()
      for (const [target, item] of chosen) {
        connectionIDs[target] = item.saved.connectionID
        blocked.set(target, item.saved)
      }
      return { resolved: {}, connectionIDs, blocked }
    }

    // Targets added from /connect, one credential each. Connections are
    // listed newest first, so the first known connection for a target wins
    // and a re-added target replaces the earlier one. A connection whose
    // credential cannot be resolved keeps its identity and blocks the target
    // from falling through to config, defaults or an older duplicate.
    async function resolveSavedTargets(): Promise<SavedResolution> {
      const integration = await ctx.integration.get({ integrationID: LOCAL_TARGETS_INTEGRATION_ID }).then(
        (result) => result.data,
        () => undefined,
      )
      const connections = Array.isArray(integration?.connections) ? integration.connections : undefined
      if (!connections) return unavailableResolution(chosenTargets)

      const credentials = connections.filter((connection) => connection.type === "credential")
      // Credential resolution is independent, so run it concurrently; outcomes
      // are applied below in the host's newest-first order.
      const outcomes = await Promise.all(
        credentials.map(async (connection) => {
          const connectionID = String(connection.id)
          try {
            const value = await ctx.integration.connection.resolve(connection)
            if (value?.type === "oauth") {
              const meta = readMetadata(value.metadata)
              if (meta) return { connectionID, saved: savedTarget(connectionID, meta, value.access) }
            }
          } catch {
            // Resolution failed; this says nothing about whether the
            // connection still exists.
          }
          // A fulfilled but unusable credential (undefined, non-OAuth or
          // unreadable metadata) is not trusted either: the previous route
          // stays blocked rather than being replaced or probed.
          return { connectionID, saved: undefined }
        }),
      )

      const known = new Map<string, SavedTarget>()
      const chosen = new Map<string, ChosenTarget>()
      for (const outcome of outcomes) {
        const saved = outcome.saved ?? knownConnections.get(outcome.connectionID)
        if (!saved) continue
        known.set(outcome.connectionID, saved)
        if (chosen.has(saved.target)) continue
        chosen.set(saved.target, { saved, resolved: Boolean(outcome.saved) })
      }

      // Rebuilding from this authoritative list is how removals take effect.
      knownConnections = known
      chosenTargets = chosen
      return resolutionFromChosen(chosen)
    }

    function isExpired(entry: InventoryEntry, now: number) {
      return now - entry.lastSuccess > INVENTORY_TTL
    }

    // Warnings are transitions, not per-tick messages. Default targets are
    // expected to be offline and stay quiet. Once an inventory expires it
    // stays quiet until a successful probe.
    function warnOnce(entry: PlanEntry, reason: WarningReason, message: string) {
      if (entry.source === "default") return
      const current = warned.get(entry.id)
      if (current === reason) return
      if (reason === "failed" && current === "expired") return
      warned.set(entry.id, reason)
      warn(message)
    }

    function expire(entry: PlanEntry) {
      inventory.delete(entry.id)
      warnOnce(entry, "expired", `Target "${entry.id}" has not responded for ${INVENTORY_TTL / 60_000} minutes; its models were removed`)
    }

    // Capability cache I/O is optional. A storage fault must not prevent
    // discovery, expiry or authoritative removal; fall back to an empty cache
    // and keep publishing. The cache never contains credentials.
    const cacheWarnings = new Set<string>()
    function warnCache(reason: string, message: string) {
      if (cacheWarnings.has(reason)) return
      cacheWarnings.add(reason)
      warn(message)
    }

    async function readCapabilityCache(): Promise<ModelCache> {
      let value: unknown
      try {
        value = await ctx.storage.get(CACHE_KEY)
      } catch (e) {
        warnCache("read", `Capability cache read failed (${errorMessage(e)}); continuing without it`)
        return {}
      }
      if (value === undefined || value === null) return {}
      if (typeof value !== "object" || Array.isArray(value)) {
        warnCache("shape", "Capability cache has an invalid shape; ignoring it")
        return {}
      }
      return value as ModelCache
    }

    async function writeCapabilityCache(cache: ModelCache) {
      try {
        await ctx.storage.set(CACHE_KEY, cache)
      } catch (e) {
        warnCache("write", `Capability cache write failed (${errorMessage(e)}); models were still discovered`)
      }
    }

    async function probeAll(): Promise<Models> {
      const saved = await resolveSavedTargets()
      const sharedKey = getProviderApiKey({ options: ctx.options })
      // Blocked saved targets join the configured input so the existing merge
      // keeps their route: a config target with the same id cannot take over,
      // and a built-in default with the same URL is suppressed. They are
      // flagged below to skip probing.
      const merged: Record<string, LocalTarget> = { ...saved.resolved }
      for (const [id, target] of saved.blocked) merged[id] = toTarget(target)
      const options = { ...ctx.options, targets: { ...ctx.options.targets, ...merged } }
      // Which ids came from the user's own config, so built-in defaults stay
      // quiet in warnings.
      const configured = getConfiguredTargets({ options: ctx.options })
      const list = getProviderTargets({ options })

      const plan: PlanEntry[] = Object.entries(list).map(([id, item]) => {
        const blocked = saved.blocked.get(id)
        if (blocked) {
          return { id, target: toTarget(blocked), source: "saved", probe: false, connectionID: blocked.connectionID }
        }
        return {
          id,
          target: item,
          source: saved.resolved[id] ? "saved" : configured[id] ? "configured" : "default",
          probe: true,
          ...(saved.connectionIDs[id] ? { connectionID: saved.connectionIDs[id] } : {}),
        }
      })

      const cache = await readCapabilityCache()

      // Probe every target concurrently, like the original implementation.
      // Each task returns its own models, so the catalog follows the plan's
      // target order (and is sorted afterwards) regardless of completion order.
      const results = await Promise.all(
        plan.map(async (entry) => {
          const previous = inventory.get(entry.id)
          // Defensive scoping: a provider-wide key is never applied to an
          // implicit built-in target, even if a future planner includes one.
          const apiKey = resolveEnv(entry.target.apiKey || (entry.source === "default" ? "" : sharedKey))
          const identity = identityOf(entry.target, apiKey)

          if (!entry.probe) {
            if (!previous) {
              warnOnce(entry, "credential", `Saved target "${entry.id}" is unavailable; no models are known yet`)
              return { models: [] as Models, cacheChanged: false }
            }
            if (previous.connectionID !== entry.connectionID || !sameIdentity(previous.identity, identity)) {
              // The target or its effective credential no longer matches this
              // inventory; do not reuse it.
              inventory.delete(entry.id)
              warned.delete(entry.id)
              warnOnce(entry, "credential", `Saved target "${entry.id}" is unavailable; its models are not reused`)
              return { models: [] as Models, cacheChanged: false }
            }
            // No probe was made, so this only checks the age of the last
            // success; the TTL is never refreshed by unverified credentials.
            if (isExpired(previous, Date.now())) {
              expire(entry)
              return { models: [] as Models, cacheChanged: false }
            }
            warnOnce(
              entry,
              "credential",
              `Saved target "${entry.id}" is unavailable; keeping its last known models for up to ${INVENTORY_TTL / 60_000} minutes`,
            )
            return { models: previous.models, cacheChanged: false }
          }

          // A connection switch or removal is a different backing even when
          // the URL and key happen to match.
          if (previous && (!sameIdentity(previous.identity, identity) || previous.connectionID !== entry.connectionID)) {
            inventory.delete(entry.id)
            warned.delete(entry.id)
          }
          try {
            const found = await probe(
              entry.target.url,
              entry.target.kind,
              { ...entry.target, apiKey },
              { auto: entry.source === "default" },
            )
            // Observe success when it happened, not when the cycle started.
            const observedAt = Date.now()
            let catalogModels = found.models
            let cacheChanged = false
            // Capability memory exists only for llama-swap. Anonymous targets
            // use the optional storage cache; authenticated ones stay in this
            // setup so another target with the same URL cannot inherit them.
            if (found.kind === "llamaswap") {
              if (apiKey) {
                const memoryKey = capabilityMemoryKey(entry.id, entry.target.url, apiKey)
                catalogModels = rememberModels(
                  capabilityMemoryCache(capabilityMemory, memoryKey),
                  entry.target.url,
                  found.models,
                ).models
              } else {
                const remembered = rememberModels(cache, entry.target.url, found.models)
                cacheChanged = remembered.changed
                catalogModels = remembered.models
              }
            }
            const models = buildModels(entry.id, entry.target.url, catalogModels, apiKey)
            inventory.set(entry.id, {
              identity,
              models,
              lastSuccess: observedAt,
              ...(entry.connectionID ? { connectionID: entry.connectionID } : {}),
            })
            warned.delete(entry.id)
            return { models, cacheChanged }
          } catch (e) {
            // Expiry is judged at the failure, not at the start of the cycle.
            const failedAt = Date.now()
            const held = inventory.get(entry.id)
            if (held && sameIdentity(held.identity, identity) && held.connectionID === entry.connectionID) {
              if (isExpired(held, failedAt)) {
                expire(entry)
                return { models: [] as Models, cacheChanged: false }
              }
              warnOnce(
                entry,
                "failed",
                `Target "${entry.id}" probe failed: ${errorMessage(e)}; keeping its last known models for up to ${INVENTORY_TTL / 60_000} minutes`,
              )
              return { models: held.models, cacheChanged: false }
            }
            warnOnce(entry, "failed", `Target "${entry.id}" probe failed: ${errorMessage(e)}`)
            return { models: [] as Models, cacheChanged: false }
          }
        }),
      )

      // Removing a target (or blocking it without known models) must also
      // discard its retained inventory.
      const planned = new Set(plan.map((entry) => entry.id))
      for (const id of [...inventory.keys()]) {
        if (!planned.has(id)) inventory.delete(id)
      }

      // A removed or re-keyed target must not leave capability observations
      // reachable from another target.
      const activeMemory = new Set(
        plan.map((entry) =>
          capabilityMemoryKey(
            entry.id,
            entry.target.url,
            resolveEnv(entry.target.apiKey || (entry.source === "default" ? "" : sharedKey)),
          ),
        ),
      )
      pruneCapabilityMemory(capabilityMemory, activeMemory)

      // rememberModels is synchronous, so concurrent tasks cannot interleave
      // its read/modify/write on the shared cache.
      if (results.some((result) => result.cacheChanged)) await writeCapabilityCache(cache)
      // Model ids are unique per target, so sorting keeps the catalog stable
      // across connection order changes and avoids spurious reloads.
      return results
        .flatMap((result) => result.models)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }

    if (getProviderApiKey({ options: ctx.options }) && ctx.options.includeDefaults !== false) {
      warn(
        "A provider-wide apiKey is configured, so built-in default targets are skipped; add any default endpoint you use as an explicit target to include it.",
      )
    }

    // Register the integration before looking up its saved connections. A
    // fresh host creates the integration entry when this transform is registered.
    await ctx.integration.transform((editor) => {
      editor.update(LOCAL_TARGETS_INTEGRATION_ID, (integration) => {
        integration.name = LOCAL_TARGETS_INTEGRATION_NAME
      })
      editor.method.update({
        integrationID: LOCAL_TARGETS_INTEGRATION_ID,
        method: {
          id: TARGET_METHOD_ID,
          type: "oauth",
          label: "Add Custom Target",
          form: [
            {
              key: "target",
              type: "string",
              title: "Target ID",
              description: "Lowercase letters, numbers, - or _",
              placeholder: "studio",
              pattern: TARGET_ID_PATTERN,
              required: true,
            },
            {
              key: "baseURL",
              type: "string",
              title: "Server URL",
              placeholder: "http://192.168.1.10:1234",
              required: true,
            },
            {
              key: "apiKey",
              type: "string",
              title: "API key",
              description: "Leave empty if the server has none, or use {env:VAR} to read it from the environment",
              placeholder: "no key",
            },
            {
              key: "models",
              type: "string",
              title: "Which models should be listed?",
              default: "loaded",
              options: [
                { label: "Loaded models only", value: "loaded" },
                {
                  label: "All models the server offers",
                  value: "all",
                  description: "llama-swap, LM Studio, Ollama or oMLX; listing does not load a model",
                },
              ],
            },
          ],
        },
        // Probe before saving so a wrong URL or key fails right away. The
        // credential holds the target itself; nothing is opened in a browser.
        async authorize(answer) {
          const id = typeof answer.target === "string" ? answer.target.trim() : ""
          const url = trimURL(typeof answer.baseURL === "string" ? answer.baseURL : "")
          const entered = typeof answer.apiKey === "string" ? answer.apiKey.trim() : ""
          const apiKey = entered.toLowerCase() === "none" ? "" : entered
          const includeUnloaded = answer.models === "all"

          if (!new RegExp(TARGET_ID_PATTERN).test(id)) {
            throw new Error("Target ID must use lowercase letters, numbers, - or _")
          }
          if (!url) throw new Error("URL is required")
          const found = await probe(url, undefined, { apiKey: resolveEnv(apiKey), includeUnloaded })
          const metadata: TargetMetadata = { target: id, url, kind: found.kind, includeUnloaded }

          return {
            url: "",
            instructions: `Found ${found.kind} at ${url}. Saving target "${id}".`,
            mode: "auto",
            callback: Promise.resolve({
              type: "oauth",
              methodID: TARGET_METHOD_ID,
              access: apiKey,
              refresh: "",
              expires: 0,
              metadata,
            } as unknown as Credential.OAuth),
          }
        },
        label: (credential) => readMetadata(credential.metadata)?.target,
      })
    })

    // Transforms must be synchronous, so they read the last probe result. A
    // refresh stages the candidate here and asks OpenCode to replay it.
    const initial = await probeAll()
    const source = { models: initial }
    let published = JSON.stringify(initial)
    let publishedModels = initial
    let pendingPublication = false
    let publicationWarned = false
    let disposed = false
    let refreshing: Promise<void> | undefined

    function refresh() {
      if (disposed) return Promise.resolve()
      refreshing ??= (async () => {
        const models = await probeAll()
        if (disposed) return
        const next = JSON.stringify(models)
        // A pending publication is replayed even when discovery is back to
        // the last published value, repairing a possibly partial reload.
        if (next === published && !pendingPublication) return
        // The host replays the transform during reload, so the candidate must
        // be staged before the call. It is only published on success.
        source.models = models
        try {
          await ctx.provider.reload()
          if (disposed) return
          published = next
          publishedModels = models
          pendingPublication = false
          publicationWarned = false
        } catch (e) {
          if (disposed) return
          pendingPublication = true
          source.models = publishedModels
          if (!publicationWarned) {
            publicationWarned = true
            warn(`Provider reload failed: ${errorMessage(e)}; retrying on the next refresh`)
          }
        }
      })()
        .catch((e) => {
          if (!disposed) warn(`Refresh failed: ${errorMessage(e)}`)
        })
        .finally(() => {
          refreshing = undefined
        })
      return refreshing
    }

    await ctx.provider.transform((editor) => {
      // A `providers.local` block in config can create the provider first.
      if (editor.get(LOCAL_PROVIDER_ID)) {
        editor.update(LOCAL_PROVIDER_ID, (provider) => {
          provider.activation = "enabled"
          provider.package ||= V2_OPENAI_COMPATIBLE_PACKAGE
          Object.assign(provider, { integrationID: LOCAL_PROVIDER_INTEGRATION_ID })
        })
        editor.models.set(LOCAL_PROVIDER_ID, source.models)
        return
      }
      editor.add({
        info: {
          id: LOCAL_PROVIDER_ID,
          name: LOCAL_PROVIDER_NAME,
          activation: "enabled",
          package: V2_OPENAI_COMPATIBLE_PACKAGE,
          integrationID: LOCAL_PROVIDER_INTEGRATION_ID,
        } as Provider.Info,
        models: source.models,
      })
    })

    const abort = new AbortController()
    const timer = setInterval(refresh, REFRESH_INTERVAL)
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
          if (event.type === "credential.updated") void refresh()
        }
      } catch (e) {
        if (!abort.signal.aborted) warn(`Event stream stopped: ${errorMessage(e)}`)
      }
    })()

    return () => {
      // Set synchronously so work that is already in flight cannot publish.
      disposed = true
      clearInterval(timer)
      abort.abort()
    }
  },
} satisfies Plugin.Plugin
