import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine, key, type Assessor, type Executor, type Trigger } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { Setup } from '../src/app/setup.ts'
import { verifyEnvironment, workerBin, workerGitConfig, writeEnvironment } from '../src/infra/environment.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'
import { apply as applyDepgraph, depgraphKind, depgraphTrigger, pollEvents, sendDepgraph, type DepgraphEvent } from '../src/sources/depgraph.ts'

// The Depgraph Source derives its notices path from the operator's home; point home at a temp dir so tests never touch it.
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal<typeof import('node:os')>()
  const { mkdtempSync } = await import('node:fs')
  const { join: joinPath } = await import('node:path')
  const home = mkdtempSync(joinPath(actual.tmpdir(), 'depgraph-home-'))
  return { ...actual, homedir: () => home }
})

// execFile with an argument array (shell:false): the safe subprocess form, never a concatenated shell string.
const runProgram = promisify(execFile)
let dir: string
let eventsFile: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'depgraph-')); eventsFile = join(dir, 'events.jsonl') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const event = (id: string, over: Partial<DepgraphEvent> = {}): DepgraphEvent => ({
  event_id: id, event_type: 'cert_expiring', logical_node_id: 'cert:example', graph_revision: 'rev1',
  observed_at: 1000, severity: 'warning', evidence: ['证书 7 天后到期'], recommended_action: '续期证书', source: 'depgraph', ...over,
})
const writeEvents = (...events: DepgraphEvent[]) => writeFileSync(eventsFile, events.map(e => JSON.stringify(e)).join('\n') + '\n')

function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'depgraph-store-')), 'db.sqlite'))
  const settings = SettingsSchema.parse({
    sources: { depgraph: { enabled: true, config: { eventsFile } } },
    policy: { sources: { depgraph: { bots: [{ id: 'depgraph' }] } }, rules: [{ id: 'ops', name: 'Server ops', enabled: true, instruction: 'Diagnose and remediate dependency-sandbox events.' }] },
    eval: { mode: 'auto' },
  })
  store.saveSettings(settings)
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(depgraphKind)
  const deployment = testDeployment()
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  const context = sourceContextOf(parts, depgraphKind)
  return { ...parts, ...context, health: board.all, store, engine, receive, sources }
}

describe('depgraph source', () => {
  it('translates an event into a bot Trigger on the affected node, keyed by event id', () => {
    const trigger = depgraphTrigger(event('e1'))
    expect(trigger).toMatchObject({
      id: key('depgraph', 'e1'), source: 'depgraph', threads: [{ source: 'depgraph', id: 'cert:example' }],
      actor: { source: 'depgraph', id: 'depgraph' }, human: false, at: new Date(1000).toISOString(),
      channel: { source: 'depgraph', address: { node: 'cert:example', eventId: 'e1' } },
      meta: { eventId: 'e1', eventType: 'cert_expiring', node: 'cert:example', severity: 'warning', revision: 'rev1' },
    })
    expect(trigger.text).toContain('[warning] cert_expiring @ cert:example')
    expect(trigger.text).toContain('续期证书')
    expect(trigger).not.toHaveProperty('addressed')
    // An event with no node (graph_stale) threads on its type instead.
    expect(depgraphTrigger(event('e2', { logical_node_id: '', event_type: 'graph_stale' })).threads[0]!.id).toBe('graph_stale')
  })

  it('listens only to the configured severities, and observes every event it listens to', () => {
    const config = depgraphKind.schema.parse({ eventsFile })
    expect(depgraphKind.scope!({ meta: { severity: 'warning' } }, config)).toEqual({ listened: true, observed: true, row: 'events' })
    expect(depgraphKind.scope!({ meta: { severity: 'critical' } }, config)).toMatchObject({ listened: true })
    expect(depgraphKind.scope!({ meta: { severity: 'info' } }, config)).toEqual({ listened: false, reason: 'severity_not_listened' })
  })

  it('takes in events once, advances the cursor, and re-reads idempotently', async () => {
    const h = host()
    writeEvents(event('e1'), event('e2', { observed_at: 1000, event_type: 'port_conflict', logical_node_id: 'svc:x' }))
    const signal = new AbortController().signal
    expect(await pollEvents(h, signal)).toEqual({ read: 2, fresh: 2 })
    expect(h.store.get(KV.depgraph.since)).toBe(1000)
    expect(await h.receive.mock.results[0]!.value).toBe('stored')
    // Re-reading the same feed stores nothing new (the Engine dedups by Trigger id).
    expect(await pollEvents(h, signal)).toEqual({ read: 2, fresh: 0 })
    // A newer scan is taken in; the cursor moves past it.
    writeEvents(event('e1'), event('e2', { observed_at: 1000 }), event('e3', { observed_at: 2000, severity: 'critical', event_type: 'scan_failed', logical_node_id: '' }))
    expect(await pollEvents(h, signal)).toEqual({ read: 3, fresh: 1 })
    expect(h.store.get(KV.depgraph.since)).toBe(2000)
    h.store.close()
  })

  it('skips torn and malformed lines without stopping, and tolerates a missing feed', async () => {
    const h = host()
    writeFileSync(eventsFile, `${JSON.stringify(event('e1'))}\n{broken\n\n${JSON.stringify(event('e2', { observed_at: 1500 }))}\n`)
    expect(await pollEvents(h, new AbortController().signal)).toEqual({ read: 2, fresh: 2 })
    rmSync(eventsFile)
    expect(await pollEvents(h, new AbortController().signal)).toEqual({ read: 0, fresh: 0 })
    h.store.close()
  })

  it('writes each reply once to the local notices file, and answers gone without a node', async () => {
    const message = (id: string, node = 'cert:example') => ({ id, channel: { source: 'depgraph', thread: `depgraph:${node}`, address: { node, eventId: 'e1' } }, text: '已续期', kind: 'reply' as const, ticketId: 't1' })
    expect(await sendDepgraph({ commands: host().commands }, message('m1'))).toBe('sent')
    expect(await sendDepgraph({ commands: host().commands }, message('m1'))).toBe('sent')
    expect(await sendDepgraph({ commands: host().commands }, message('m2'))).toBe('sent')
    expect(await sendDepgraph({ commands: host().commands }, message('m3', ''))).toBe('gone')
    const { homedir } = await import('node:os')
    const lines = readFileSync(join(homedir(), '.dsh', 'depgraph', 'butler-replies.jsonl'), 'utf8').split('\n').filter(l => l.trim())
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 'm1', node: 'cert:example', text: '已续期', ticketId: 't1' })
  })

  it('lists the depgraph scanner as a bot by default, so its events can become inferred candidates', () => {
    const part = depgraphKind.policy!.schema.parse({})
    expect(part.bots).toEqual([{ id: 'depgraph' }])
    expect(depgraphKind.policy!.rows!({})).toEqual([{ id: 'events', label: { zh: '图谱事件', en: 'Graph events' }, note: { zh: '全部事件', en: 'All events' },
      cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }])
  })

  it('registers its kind through the plugin entry and reports setupPending while setup waits', async () => {
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => SettingsSchema.parse({}), board)
    const disposers: (() => unknown)[] = []
    applyDepgraph({ orchestrator: { sources, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf({ sources, configured: () => false, ready: Promise.resolve() } as never, kind) },
      effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
    await vi.waitFor(() => expect(board.all.depgraph).toBeDefined())
    expect(sources.kind('depgraph')).toBe(depgraphKind)
    expect(board.all.depgraph).toMatchObject({ state: 'paused', code: 'setupPending' })
    for (const dispose of disposers) await dispose()
    expect(sources.kind('depgraph')).toBeUndefined()
  })
})

describe('local mode (no GitHub account)', () => {
  const localDeployment = (stateDir: string) => testDeployment({ stateDir, repository: '', github: { cli: '', login: '', noreply: '' }, feishu: undefined })

  it('makes the gh shim fail and writes no GitHub credential helper', async () => {
    const stateDir = join(dir, 'state')
    await writeEnvironment(localDeployment(stateDir), ['personal-gh'])
    const bin = workerBin(stateDir)
    await expect(runProgram(join(bin, 'gh'), ['api', 'user'])).rejects.toMatchObject({ code: 1, stderr: 'gh is unavailable: this installation has no GitHub account.\n' })
    await expect(runProgram(join(bin, 'personal-gh'), [])).rejects.toMatchObject({ code: 1, stderr: 'personal-gh is blocked in this installation.\n' })
    const gitConfig = readFileSync(workerGitConfig(stateDir), 'utf8')
    expect(gitConfig).not.toContain('github.com')
    expect(gitConfig).toContain('useConfigOnly = true')
  })

  it('verifies the environment without a GitHub helper', async () => {
    await expect(verifyEnvironment(localDeployment(join(dir, 'state')), {} as never, new AbortController().signal)).resolves.toBeUndefined()
  })

  it('Setup resolves a local deployment when a local Source is enabled and GitHub is not ready', async () => {
    const stateDir = join(dir, 'state'); mkdirSync(stateDir, { recursive: true })
    const setup = new Setup({ context: { subprocess: {} as never, logger: { warn: () => {}, info: () => {} } } as never,
      machine: testMachine({ stateDir }), lifetime: new AbortController().signal, restart: () => {} })
    const settings = SettingsSchema.parse({ sources: { depgraph: { enabled: true, config: {} } } })
    expect(await setup.run(settings)).toBe(true)
    expect(setup.configured()).toBe(true)
    expect(setup.deployment.repository).toBe('')
    expect(setup.deployment.github.cli).toBe('')
    setup.restore()
  })

  it('Setup still requires GitHub when no local Source is enabled (original behavior preserved)', async () => {
    const stateDir = join(dir, 'state2'); mkdirSync(stateDir, { recursive: true })
    const setup = new Setup({ context: { subprocess: {} as never, logger: { warn: () => {}, info: () => {} } } as never,
      machine: testMachine({ stateDir }), lifetime: new AbortController().signal, restart: () => {} })
    expect(await setup.run(SettingsSchema.parse({}))).toBe(false)
    expect(setup.problem).toMatchObject({ place: 'github', code: 'repositoryUnset' })
    setup.restore()
  })
})