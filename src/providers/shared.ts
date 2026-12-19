import { LOCAL_PLUGIN_SERVICE } from "../constants"
import type { LocalModel, LocalProviderKind, LocalTarget } from "../types"

export type ProviderImpl = {
  detect(url: string, headers?: Record<string, string>, options?: { explicit?: boolean }): Promise<boolean>
  probe(url: string, headers?: Record<string, string>, target?: LocalTarget): Promise<LocalModel[]>
}

export type ProviderMap = Record<LocalProviderKind, ProviderImpl>

// Listing problems are reported through the same service prefix as plugin
// warnings. Callers must include counts or reasons, never record contents.
export function warnProvider(message: string) {
  console.warn(`[${LOCAL_PLUGIN_SERVICE}] ${message}`)
}
