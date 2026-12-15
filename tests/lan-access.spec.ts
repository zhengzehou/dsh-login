import { describe, expect, it } from 'vitest'
import {
  detectLanAddress,
  isLoopbackBind,
  lanAccessPatchYaml,
  LanAccessUnsupportedError,
  rankLanAddress,
  reachableLoopbackUrl,
  readLanAccessState,
  setLanAccess,
  supportsWildcardBind,
  type ConfigEditorLike,
  type LanAccessDeps,
} from '../src/lan-access.ts'
import type { LoopbackRelayLike, LoopbackRelayStatus } from '../src/loopback-relay.ts'

/** Harness < 0.2.1-alpha.2: the webserver schema still accepts 0.0.0.0. */
class WildcardWebServer {
  static Config = (input: Record<string, unknown>): Record<string, unknown> => input
}

/** Harness ≥ 0.2.1-alpha.2: the schema rejects a wildcard bind at load. */
class StrictWebServer {
  static Config = (): never => { throw new Error('webserver: wildcard not supported') }
}

/** The bundle row this profile inherits (raw `!!js` expressions intact). */
function inheritedConfig(): Record<string, unknown> {
  return {
    host: { __jsExpr: "ctx.webStartup.host ?? '127.0.0.1'" },
    port: { __jsExpr: 'ctx.webStartup.port ?? 3080' },
    tls: { __jsExpr: 'ctx.webStartup.tls' },
    compression: 'gzip',
    compressionLevel: 1,
    compressionThresholdBytes: 1024,
  }
}

function makeEditor(current: Record<string, unknown> = inheritedConfig()): {
  editor: ConfigEditorLike
  writes: Array<Record<string, unknown>>
} {
  const writes: Array<Record<string, unknown>> = []
  const row = { options: { id: 'webserver', name: '@deepseek-ai/dsh-host-webserver', config: current } }
  return {
    writes,
    editor: {
      documentPath: '/profile/cordis.patch.yml',
      entries: () => [row],
      edit: async (_entry, change) => {
        writes.push(change(structuredClone(current), structuredClone(inheritedConfig())))
      },
    },
  }
}

function makeDeps(editor: ConfigEditorLike | undefined, webServer: unknown, lanHost: string | null = '192.168.1.20'): LanAccessDeps {
  return {
    getWebServer: () => webServer as { host: string; port: number },
    getEditor: () => editor,
    getPatchPath: () => '/profile/cordis.patch.yml',
    warn: () => {},
    detectLanHost: () => lanHost ?? undefined,
  }
}

describe('isLoopbackBind', () => {
  it('folds the loopback spellings', () => {
    expect(isLoopbackBind(undefined)).toBe(true)
    expect(isLoopbackBind('')).toBe(true)
    expect(isLoopbackBind('127.0.0.1')).toBe(true)
    expect(isLoopbackBind('127.1.2.3')).toBe(true)
    expect(isLoopbackBind('::1')).toBe(true)
    expect(isLoopbackBind('localhost')).toBe(true)
  })

  it('treats wildcard and LAN literals as externally reachable', () => {
    expect(isLoopbackBind('0.0.0.0')).toBe(false)
    expect(isLoopbackBind('192.168.1.20')).toBe(false)
    expect(isLoopbackBind('10.0.0.5')).toBe(false)
  })
})

describe('rankLanAddress', () => {
  it('prefers private ranges and physical NICs', () => {
    expect(rankLanAddress([
      { name: 'eth1', address: '172.17.0.1' },
      { name: 'Wi-Fi', address: '10.0.0.5' },
      { name: 'WLAN', address: '192.168.1.20' },
    ])).toBe('192.168.1.20')
    expect(rankLanAddress([
      { name: 'vEthernet (WSL)', address: '192.168.1.99' },
      { name: 'Ethernet', address: '10.0.0.5' },
    ])).toBe('10.0.0.5')
  })

  it('ignores link-local addresses and empty input', () => {
    expect(rankLanAddress([{ name: 'Ethernet', address: '169.254.10.2' }])).toBeUndefined()
    expect(rankLanAddress([])).toBeUndefined()
  })

  it('detectLanAddress returns a string or nothing, never throws', () => {
    const detected = detectLanAddress()
    expect(detected === undefined || typeof detected === 'string').toBe(true)
  })
})

describe('supportsWildcardBind', () => {
  it('reads the running webserver schema', () => {
    expect(supportsWildcardBind(new WildcardWebServer())).toBe(true)
    expect(supportsWildcardBind(new StrictWebServer())).toBe(false)
    expect(supportsWildcardBind(undefined)).toBe(false)
  })
})

describe('readLanAccessState', () => {
  it('derives enabled from a non-loopback bind and picks the target host', () => {
    const { editor } = makeEditor()
    const state = readLanAccessState(makeDeps(editor, { host: '192.168.1.20', port: 3080 }))
    expect(state.enabled).toBe(true)
    expect(state.boundHost).toBe('192.168.1.20')
    expect(state.port).toBe(3080)
    expect(state.hotApply).toBe(true)
    expect(state.patchPath).toBe('/profile/cordis.patch.yml')
  })

  it('prefers 0.0.0.0 when the harness accepts it, otherwise the LAN literal', () => {
    const strict = readLanAccessState(makeDeps(makeEditor().editor, new StrictWebServer()))
    expect(strict.wildcard).toBe(false)
    expect(strict.host).toBe('192.168.1.20')
    expect(strict.lanHost).toBe('192.168.1.20')

    const wildcard = readLanAccessState(makeDeps(makeEditor().editor, new WildcardWebServer()))
    expect(wildcard.wildcard).toBe(true)
    expect(wildcard.host).toBe('0.0.0.0')
  })
})

describe('setLanAccess', () => {
  it('writes 0.0.0.0 when the harness still accepts wildcard binds', async () => {
    const { editor, writes } = makeEditor()
    const result = await setLanAccess(makeDeps(editor, new WildcardWebServer()), true)
    expect(result).toEqual({ host: '0.0.0.0', mode: 'wildcard' })
    expect(writes).toHaveLength(1)
    expect(writes[0]?.host).toBe('0.0.0.0')
    // The port expression (and the rest of the row) survives the rewrite.
    expect(writes[0]?.port).toEqual({ __jsExpr: 'ctx.webStartup.port ?? 3080' })
    expect(writes[0]?.compression).toBe('gzip')
  })

  it('falls back to the detected LAN IPv4 on a strict harness', async () => {
    const { editor, writes } = makeEditor()
    const result = await setLanAccess(makeDeps(editor, new StrictWebServer()), true)
    expect(result).toEqual({ host: '192.168.1.20', mode: 'lan-ip' })
    expect(writes[0]?.host).toBe('192.168.1.20')
  })

  it('restores the inherited host (deleting the override) when disabled', async () => {
    const current = { ...inheritedConfig(), host: '192.168.1.20' }
    const { editor, writes } = makeEditor(current)
    const result = await setLanAccess(makeDeps(editor, new StrictWebServer()), false)
    expect(result).toEqual({ host: '127.0.0.1', mode: 'loopback' })
    expect(writes[0]?.host).toEqual({ __jsExpr: "ctx.webStartup.host ?? '127.0.0.1'" })
  })

  it('refuses to enable without a LAN IPv4', async () => {
    const { editor, writes } = makeEditor()
    await expect(setLanAccess(makeDeps(editor, new StrictWebServer(), null), true)).rejects.toThrow(/局域网 IPv4/)
    expect(writes).toHaveLength(0)
  })

  it('reports an unsupported harness when configEditor is absent', async () => {
    const deps = makeDeps(undefined, new WildcardWebServer())
    await expect(setLanAccess(deps, true)).rejects.toBeInstanceOf(LanAccessUnsupportedError)
    expect(readLanAccessState(deps).hotApply).toBe(false)
  })

  it('rejects a composition without the webserver row', async () => {
    const editor: ConfigEditorLike = { entries: () => [], edit: async () => {} }
    await expect(setLanAccess(makeDeps(editor, new WildcardWebServer()), true)).rejects.toThrow(/webserver/)
  })
})

describe('lanAccessPatchYaml', () => {
  it('documents the exact row the editor writes', () => {
    const yaml = lanAccessPatchYaml('0.0.0.0')
    expect(yaml).toContain('- id: webserver')
    expect(yaml).toContain("host: '0.0.0.0'")
    expect(yaml).toContain('port: !!js ctx.webStartup.port ?? 3080')
    expect(yaml).toContain('tls: !!js ctx.webStartup.tls')
  })
})


describe('reachableLoopbackUrl', () => {
  it('answers with the loopback literal for loopback, wildcard and relayed binds', () => {
    expect(reachableLoopbackUrl('127.0.0.1', 3080, false)).toBe('http://127.0.0.1:3080')
    expect(reachableLoopbackUrl('::1', 3080, false)).toBe('http://[::1]:3080')
    expect(reachableLoopbackUrl('0.0.0.0', 3080, false)).toBe('http://127.0.0.1:3080')
    expect(reachableLoopbackUrl('::', 3080, false)).toBe('http://[::1]:3080')
  })

  it('only offers 127.0.0.1 on a LAN bind while the relay is active', () => {
    expect(reachableLoopbackUrl('192.168.1.20', 3080, false)).toBeNull()
    expect(reachableLoopbackUrl('192.168.1.20', 3080, true)).toBe('http://127.0.0.1:3080')
    expect(reachableLoopbackUrl('192.168.1.20', null, true)).toBeNull()
  })
})

function makeRelay(active = false): {
  relay: LoopbackRelayLike
  events: string[]
} {
  const events: string[] = []
  let status: LoopbackRelayStatus = {
    active,
    listenHost: '127.0.0.1',
    listenPort: active ? 3080 : null,
    targetHost: active ? '192.168.1.20' : null,
    targetPort: active ? 3080 : null,
    error: null,
  }
  return {
    events,
    relay: {
      sync: async () => { events.push('sync') },
      pause: async () => {
        events.push('pause')
        status = { ...status, active: false, listenPort: null }
      },
      resume: () => { events.push('resume') },
      shutdown: async () => { events.push('shutdown') },
      status: () => status,
    },
  }
}

describe('LAN access relay orchestration', () => {
  it('reports loopback reachability through the relay in the live state', () => {
    const { relay } = makeRelay(true)
    const deps: LanAccessDeps = { ...makeDeps(makeEditor().editor, { host: '192.168.1.20', port: 3080 }), relay }
    const state = readLanAccessState(deps)
    expect(state.enabled).toBe(true)
    expect(state.relayAvailable).toBe(true)
    expect(state.loopbackRelay).toBe(true)
    expect(state.loopbackUrl).toBe('http://127.0.0.1:3080')
  })

  it('reports no loopback URL when the relay is down', () => {
    const { relay } = makeRelay(false)
    const deps: LanAccessDeps = { ...makeDeps(makeEditor().editor, { host: '192.168.1.20', port: 3080 }), relay }
    const state = readLanAccessState(deps)
    expect(state.loopbackRelay).toBe(false)
    expect(state.loopbackUrl).toBeNull()
  })

  it('starts the relay after the edit that moves the bind onto the LAN IP', async () => {
    const { editor } = makeEditor()
    const { relay, events } = makeRelay(false)
    const originalEdit = editor.edit
    const edit = async (...args: Parameters<ConfigEditorLike['edit']>): Promise<void> => {
      events.push('edit')
      await originalEdit(...args)
    }
    const deps: LanAccessDeps = { ...makeDeps({ ...editor, edit }, new StrictWebServer()), relay }
    const result = await setLanAccess(deps, true)
    expect(result).toEqual({ host: '192.168.1.20', mode: 'lan-ip' })
    expect(events).toEqual(['edit', 'sync'])
  })

  it('pauses the relay before the edit that moves the bind back to loopback, then resumes', async () => {
    const current = { ...inheritedConfig(), host: '192.168.1.20' }
    const { editor } = makeEditor(current)
    const { relay, events } = makeRelay(true)
    const originalEdit = editor.edit
    const edit = async (...args: Parameters<ConfigEditorLike['edit']>): Promise<void> => {
      events.push('edit')
      await originalEdit(...args)
    }
    const deps: LanAccessDeps = { ...makeDeps({ ...editor, edit }, new StrictWebServer()), relay }
    const result = await setLanAccess(deps, false)
    expect(result).toEqual({ host: '127.0.0.1', mode: 'loopback' })
    expect(events).toEqual(['pause', 'edit', 'resume'])
  })

  it('resumes the relay when the edit fails and the LAN bind stays in place', async () => {
    const { editor } = makeEditor()
    const { relay, events } = makeRelay(true)
    const failing: ConfigEditorLike = {
      ...editor,
      edit: async () => {
        events.push('edit')
        throw new Error('reconcile failed')
      },
    }
    const deps: LanAccessDeps = { ...makeDeps(failing, new StrictWebServer()), relay }
    await expect(setLanAccess(deps, false)).rejects.toThrow(/reconcile failed/)
    expect(events).toEqual(['pause', 'edit', 'resume'])
  })
})
