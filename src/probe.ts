import type { LocalProviderKind, LocalTarget } from "./types"

import { supportedProviders, supportedProviderKinds } from "./providers"
import { authHeaders, rootURL } from "./url"

export type ProbeTarget = Pick<LocalTarget, "apiKey" | "includeUnloaded">

// Built-in implicit targets share provider default URLs. They must keep auto
// discovery plus the expected-kind check, because several of them can answer
// on the same port. Explicit configured/saved targets instead ask their named
// detector directly, so a different earlier detector cannot mask them.
export type ProbeOptions = {
  auto?: boolean
}

export async function detect(url: string, apiKey?: string, skip?: LocalProviderKind): Promise<LocalProviderKind | null> {
  const root = rootURL(url)
  const headers = authHeaders(apiKey)

  for (const kind of supportedProviderKinds) {
    if (kind === skip) continue
    if (await supportedProviders[kind].detect(root, headers)) return kind
  }

  return null
}

// Every detector swallows errors, so a rejected key looks like an unknown
// server. Check once more to tell the two apart in the error.
async function notDetected(url: string, root: string, headers: Record<string, string>) {
  const status = await fetch(root + "/v1/models", {
    headers,
    signal: AbortSignal.timeout(1000),
  }).then(
    (res) => res.status,
    () => undefined,
  )
  if (status === 401 || status === 403) {
    return new Error(`${url} rejected the request (HTTP ${status}), check the target's API key`)
  }
  return new Error(`No supported local provider detected at: ${url}`)
}

export async function probe(
  url: string,
  kind?: LocalProviderKind,
  target: ProbeTarget = {},
  options: ProbeOptions = {},
) {
  const root = rootURL(url)
  const headers = authHeaders(target.apiKey)
  let detected: LocalProviderKind | null

  if (kind && !options.auto) {
    // Explicit target: try its named detector first and only run discovery on
    // failure, to tell a wrong backend from an authentication problem.
    detected = (await supportedProviders[kind].detect(root, headers, { explicit: true })) ? kind : null
    if (!detected && kind !== "openai") {
      const found = await detect(root, target.apiKey, kind)
      if (found) throw new Error(`Expected ${kind} at ${url} but detected ${found}`)
    }
  } else if (kind === "openai") {
    // Every backend also matches the generic "openai" kind, so asking for it
    // explicitly skips detection of the specific backends.
    detected = (await supportedProviders.openai.detect(root, headers)) ? kind : null
  } else {
    detected = await detect(root, target.apiKey)
  }

  if (!detected) throw await notDetected(url, root, headers)

  if (kind && detected !== kind) {
    throw new Error(`Expected ${kind} at ${url} but detected ${detected}`)
  }

  return {
    kind: detected,
    models: await supportedProviders[detected].probe(root, headers, { url, ...target }),
  }
}
