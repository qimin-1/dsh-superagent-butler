/**
 * The Depgraph Source: turns the dependency-sandbox plugin's idempotent event feed into Triggers. It reads the shared
 * `events.jsonl` the depgraph plugin appends on every scan (file IPC across DSH profiles, so no loopback HTTP and no
 * credentials), translates each event into a bot Trigger on the affected node's Thread, and replies through a local
 * notices file. Events are inferred candidates only: the scanner is a bot, never a person, so work starts only under
 * `auto` accept mode with a matching enabled rule.
 */
import type { Context } from '@deepseek-ai/cordis'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'

const SOURCE = 'depgraph'
/** The depgraph plugin's data directory under the operator's DSH home; both profiles share it. */
const depgraphDir = (): string => join(homedir(), '.dsh', 'depgraph')
const defaultEventsFile = (): string => join(depgraphDir(), 'events.jsonl')
const repliesFile = (): string => join(depgraphDir(), 'butler-replies.jsonl')

const ConfigSchema = z.object({
  eventsFile: z.string().trim().min(1).default(defaultEventsFile()),
  pollSeconds: z.number().int().min(5).max(3600).default(30),
  severities: z.array(z.enum(['critical', 'warning', 'info'])).min(1).default(['critical', 'warning']),
}).strict()
export type DepgraphConfig = z.infer<typeof ConfigSchema>

/** One event as the depgraph plugin's `deriveEvents` writes it; `observed_at` is a millisecond timestamp. */
const EventSchema = z.looseObject({
  event_id: z.string().min(1),
  event_type: z.string().min(1),
  logical_node_id: z.string().default(''),
  graph_revision: z.string().default(''),
  observed_at: z.number().int().nonnegative(),
  severity: z.enum(['critical', 'warning', 'info']),
  evidence: z.array(z.string()).default([]),
  recommended_action: z.string().default(''),
  source: z.string().default(SOURCE),
})
export type DepgraphEvent = z.infer<typeof EventSchema>

/** The Trigger of one graph event; the scanner is a bot, so it can only ever yield an inferred candidate. */
export function depgraphTrigger(event: DepgraphEvent): Trigger {
  const node = event.logical_node_id || event.event_type
  const text = `[${event.severity}] ${event.event_type}`
    + (event.logical_node_id ? ` @ ${event.logical_node_id}` : '')
    + (event.recommended_action ? ` — 建议: ${event.recommended_action}` : '')
    + (event.evidence.length ? `\n证据: ${event.evidence.join(' | ')}` : '')
  return {
    id: key(SOURCE, event.event_id),
    source: SOURCE,
    threads: [{ source: SOURCE, id: node }],
    actor: { source: SOURCE, id: SOURCE },
    human: false,
    at: new Date(event.observed_at).toISOString(),
    text,
    channel: { source: SOURCE, thread: `${SOURCE}:${node}`, address: { node, eventId: event.event_id } },
    meta: {
      eventId: event.event_id, eventType: event.event_type, node, severity: event.severity,
      revision: event.graph_revision, recommendedAction: event.recommended_action, evidence: event.evidence,
      observedAt: event.observed_at,
    },
  }
}

/** Reads the event feed, takes in each event at or after the cursor, and advances the cursor past them. */
export async function pollEvents(ctx: SourceContext, signal: AbortSignal): Promise<{ read: number; fresh: number }> {
  const config = ctx.config<DepgraphConfig>(SOURCE)
  if (!config) return { read: 0, fresh: 0 }
  const since = ctx.state.get(KV.depgraph.since) ?? 0
  let text: string
  try { text = await readFile(config.eventsFile, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { read: 0, fresh: 0 }
    throw error
  }
  let read = 0
  let fresh = 0
  let maxAt = since
  for (const line of text.split('\n')) {
    if (signal.aborted) throw new Error('The depgraph Source stopped during the read')
    const trimmed = line.trim()
    if (!trimmed) continue
    let raw: unknown
    try { raw = JSON.parse(trimmed) } catch { continue /* a torn line; the store writes atomically, skip and continue */ }
    const parsed = EventSchema.safeParse(raw)
    if (!parsed.success) continue
    const event = parsed.data
    read++
    // Events at the cursor timestamp are re-read so same-scan siblings are never missed; the Engine dedups by id.
    if (event.observed_at < since) continue
    const trigger = depgraphTrigger(event)
    const result = await ctx.receive(trigger)
    if (result === 'stored') fresh++
    if (event.observed_at > maxAt) maxAt = event.observed_at
    ctx.threads.describe(threadKey(trigger.threads[0]!), {
      label: String(trigger.meta.node),
      facts: { severity: { label: { zh: '严重度', en: 'Severity' }, value: event.severity } },
    })
  }
  if (maxAt > since) ctx.state.set(KV.depgraph.since, maxAt)
  return { read, fresh }
}

/** Appends a reply to the local notices file once per message id; the depgraph side can read these back. */
export async function sendDepgraph(_host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const address = message.channel.address
  if (!address.node) return 'gone'
  const file = repliesFile()
  let existing: string[] = []
  try { existing = (await readFile(file, 'utf8')).split('\n').filter(line => line.trim()) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (existing.some(line => { try { return JSON.parse(line).id === message.id } catch { return false } })) return 'sent'
  const record = JSON.stringify({
    id: message.id, at: new Date().toISOString(), kind: message.kind, ticketId: message.ticketId ?? '',
    node: address.node, eventId: address.eventId ?? '', text: message.text,
  })
  const kept = [...existing, record].slice(-500)
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, kept.join('\n') + '\n', 'utf8')
  await rename(temporary, file)
  return 'sent'
}

export const depgraphKind: SourceKind<DepgraphConfig> = {
  kind: SOURCE,
  title: { zh: '依赖沙盒', en: 'Dependency sandbox' },
  description: {
    zh: '接收依赖沙盒图谱插件扫描产生的事件（证书到期、悬空依赖、端口冲突、结构漂移等），作为推断候选交给评估。',
    en: 'Receives the events the dependency-sandbox graph plugin produces on each scan (expiring certificates, dangling dependencies, port conflicts, structural drift) as inferred candidates for assessment.',
  },
  schema: ConfigSchema,
  fields: [
    { key: 'eventsFile', type: 'text', label: { zh: '事件文件', en: 'Events file' },
      hint: { zh: 'depgraph 插件追加的 events.jsonl 绝对路径；两个 profile 共享同一数据目录。', en: 'Absolute path of the events.jsonl the depgraph plugin appends; both profiles share one data directory.' } },
    { key: 'severities', type: 'rows', label: { zh: '接收的严重度', en: 'Severities received' }, columns: [
      { key: 'value', type: 'select', label: { zh: '严重度', en: 'Severity' }, options: [
        { value: 'critical', label: { zh: '严重', en: 'Critical' } },
        { value: 'warning', label: { zh: '警告', en: 'Warning' } },
        { value: 'info', label: { zh: '记录', en: 'Info' } }] },
    ] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 5, max: 3600,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: [SOURCE],
  scope({ meta }, config) {
    const severity = String(meta.severity ?? '')
    if (!config.severities.includes(severity as DepgraphConfig['severities'][number])) return { listened: false, reason: 'severity_not_listened' }
    return { listened: true, observed: true, row: 'events' }
  },
  channel: {
    allowed: address => !!address.node,
    send: sendDepgraph,
    link: address => ({ url: '', label: { zh: `依赖沙盒 ${address.node ?? ''}`, en: `Dependency sandbox ${address.node ?? ''}` } }),
  },
  threadContext: {
    messageId: trigger => String(trigger.meta.eventId ?? ''),
    async read(_commands, trigger, _part, _cursor, config) {
      const node = String(trigger.meta.node ?? '')
      let text = ''
      try { text = await readFile(config.eventsFile, 'utf8') } catch { /* no feed yet */ }
      const messages = text.split('\n').flatMap(line => {
        const trimmed = line.trim()
        if (!trimmed) return []
        let raw: unknown
        try { raw = JSON.parse(trimmed) } catch { return [] }
        const parsed = EventSchema.safeParse(raw)
        if (!parsed.success) return []
        const event = parsed.data
        if ((event.logical_node_id || event.event_type) !== node) return []
        return [{ id: event.event_id, from: SOURCE, at: new Date(event.observed_at).toISOString(), text: depgraphTrigger(event).text, bot: true as const }]
      }).slice(-20)
      return { messages, body: { node, messages } }
    },
  },
  find: query => ({ threads: [], terms: [...new Set(query.match(/\b(?:svc|host|cert|domain|endpoint|agent|proc):[^\s]+/g) ?? [])] }),
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict()).default([{ id: SOURCE }]),
    }).strict(),
    fields: [
      { key: 'allowed', type: 'rows', label: { zh: '能发起工作的人', en: 'People who may originate work' }, columns: [
        { key: 'id', type: 'text', label: { zh: '标识', en: 'Id' } },
        { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
      { key: 'bots', type: 'rows', label: { zh: '事件可成为候选的机器人', en: 'Bots whose events may become candidates' },
        hint: { zh: '默认列入 depgraph 扫描器。它的事件在 auto 模式下、匹配启用规则时成为工单；它不能发起明确请求或停止工单。', en: 'The depgraph scanner is listed by default. Its events become tickets under auto mode when a enabled rule matches; it never makes an explicit request or stops a ticket.' },
        columns: [
          { key: 'id', type: 'text', label: { zh: '标识', en: 'Id' } },
          { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
    ],
    explicit: { zh: '依赖沙盒是自动扫描器，其事件只作为推断候选；把 depgraph 留在机器人名单、开 auto 模式并启用匹配规则后成为工单。', en: 'The dependency sandbox is an automated scanner; its events are only inferred candidates. They become tickets with depgraph on the bot list, auto mode, and a matching enabled rule.' },
    rows: () => [{ id: 'events', label: { zh: '图谱事件', en: 'Graph events' }, note: { zh: '全部事件', en: 'All events' },
      cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }],
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_DEPGRAPH_NODE', description: { zh: '触发工单的图谱节点；工单不是从依赖沙盒来的时为空', en: 'The graph node that started the ticket; empty when the ticket did not start on the dependency sandbox' } },
      { key: 'DSH_SUPERAGENT_DEPGRAPH_EVENT', description: { zh: '触发工单的事件类型', en: 'The event type that started the ticket' } },
      { key: 'DSH_SUPERAGENT_DEPGRAPH_REVISION', description: { zh: '事件观测到的图谱 revision（结构指纹）', en: 'The graph revision the event was observed on' } },
    ],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_DEPGRAPH_NODE: trigger?.source === SOURCE ? String(trigger.meta.node ?? '') : '',
      DSH_SUPERAGENT_DEPGRAPH_EVENT: trigger?.source === SOURCE ? String(trigger.meta.eventType ?? '') : '',
      DSH_SUPERAGENT_DEPGRAPH_REVISION: trigger?.source === SOURCE ? String(trigger.meta.revision ?? '') : '',
    }),
  },
}

export const name = 'dsh-superagent-depgraph'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(depgraphKind), 'depgraph: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, depgraphKind)
    const controller = new AbortController()
    // DSH ends its process on an unhandled rejection, so a failure that escapes the loop becomes the Source's health.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report(SOURCE, { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<DepgraphConfig>(SOURCE)
    if (!config) ctx.report(SOURCE, health('paused', 'sourceOff'))
    else {
      const at = new Date().toISOString()
      try {
        const { read, fresh } = await pollEvents(ctx, signal)
        failures = 0
        ctx.report(SOURCE, { state: 'ready', detail: `${read} events, ${fresh} new`, at })
      } catch (error) {
        failures += 1
        if (!signal.aborted && failures >= 3) ctx.report(SOURCE, health('error', 'pollFailures', { count: String(failures), error: String(error) }))
      }
    }
    await delay((config?.pollSeconds ?? 30) * 1000, undefined, { signal }).catch(() => {})
  }
}