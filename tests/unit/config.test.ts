import { expect, test } from "bun:test"

import { getConfiguredTargets, getProviderTargets } from "../../src/config"
import { supportedProviderDefaultURLs } from "../../src/providers"
import { baseURL } from "../../src/url"

test("includes supported default targets by default", () => {
  const targets = getProviderTargets()

  expect(Object.keys(targets)).toEqual(Object.keys(supportedProviderDefaultURLs))
  for (const [id, url] of Object.entries(supportedProviderDefaultURLs)) {
    expect(targets[id]).toEqual({
      url: baseURL(url),
      kind: id,
    })
  }
})

test("keeps configured targets explicit-only", () => {
  const targets = getConfiguredTargets({
    options: {
      targets: {
        studio: {
          url: "http://192.168.1.10:1234",
          kind: "lmstudio",
        },
      },
    },
  })

  expect(targets).toEqual({
    studio: {
      url: "http://192.168.1.10:1234/v1",
      kind: "lmstudio",
    },
  })
})

test("keeps a non-empty target api key", () => {
  const targets = getConfiguredTargets({
    options: {
      targets: {
        swap: {
          url: "https://swap.example.com",
          kind: "llamaswap",
          apiKey: "secret",
        },
        open: {
          url: "http://192.168.1.10:1234",
          apiKey: "",
        },
      },
    },
  })

  expect(targets).toEqual({
    swap: {
      url: "https://swap.example.com/v1",
      kind: "llamaswap",
      apiKey: "secret",
    },
    open: {
      url: "http://192.168.1.10:1234/v1",
    },
  })
})

test("configured targets override defaults and suppress duplicate urls", () => {
  const targets = getProviderTargets({
    options: {
      targets: {
        ollama: {
          url: "http://192.168.1.20:11434",
          kind: "ollama",
        },
        studio: {
          url: "http://127.0.0.1:1234",
          kind: "lmstudio",
        },
      },
    },
  })

  expect(targets.ollama).toEqual({
    url: "http://192.168.1.20:11434/v1",
    kind: "ollama",
  })
  expect(targets.studio).toEqual({
    url: "http://127.0.0.1:1234/v1",
    kind: "lmstudio",
  })
  expect(targets.lmstudio).toBeUndefined()
})

test("supports opting out of default targets", () => {
  const targets = getProviderTargets({
    options: {
      includeDefaults: false,
      targets: {
        studio: {
          url: "http://192.168.1.10:1234",
          kind: "lmstudio",
        },
      },
    },
  })

  expect(targets).toEqual({
    studio: {
      url: "http://192.168.1.10:1234/v1",
      kind: "lmstudio",
    },
  })
})

test("skips implicit defaults when a provider-wide key is configured", () => {
  const targets = getProviderTargets({
    options: {
      apiKey: "dummy-shared-key",
      targets: {
        studio: {
          url: "http://192.168.1.10:1234",
          kind: "lmstudio",
        },
      },
    },
  })

  // Only the explicit target may use the provider-wide key. No built-in
  // default endpoint is planned or advertised.
  expect(targets).toEqual({
    studio: {
      url: "http://192.168.1.10:1234/v1",
      kind: "lmstudio",
    },
  })
})

test("keeps an explicit legacy baseURL as the only target with a shared key", () => {
  const targets = getProviderTargets({
    options: {
      apiKey: "dummy-shared-key",
      baseURL: "http://192.168.1.10:1234",
    },
  })

  expect(targets).toEqual({
    default: { url: "http://192.168.1.10:1234/v1" },
  })
})

test("keeps all defaults when no shared key is configured", () => {
  const targets = getProviderTargets({ options: { targets: {} } })

  expect(Object.keys(targets)).toEqual(Object.keys(supportedProviderDefaultURLs))
})
