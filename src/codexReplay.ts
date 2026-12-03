import * as fs from 'fs'
import type { TimelineEntry, SessionSummaryCard } from './summarizers/summarizerTypes'

type RecordValue = Record<string, unknown>
function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}
function text(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(v => text(record(v).text)).filter(Boolean).join('\n')
  return ''
}
function number(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) ? value : 0 }

/** Transcript content is loaded only when a trace is opened, never into every summary/SSE frame.
 * Reasoning records and encrypted content are deliberately excluded from the replay. */
export function parseCodexReplay(entries: unknown[], model: string, content = false) {
  const timeline: TimelineEntry[] = []
  const calls = new Map<string, TimelineEntry>()
  const seenUsage = new Set<string>()
  const modernUsage = entries.some(e => record(e).type === 'token_usage_record')
  let startTime = '', endTime = '', durationMs: number | undefined
  let completed = false, serial = 0
  let lastUsage = ''
  let currentModel = model
  const messages: Array<{ entry: TimelineEntry; modern: boolean; body: string }> = []
  // Bound each rendered field, and disclose when the local source exceeds it.
  const limit = 128 * 1024
  function field(value: string): string { return value.length > limit ? value.slice(0, limit) + '\n[Replay display truncated at 131,072 characters]' : value }
  for (const raw of entries) {
    const entry = record(raw), p = record(entry.payload), ts = text(entry.timestamp)
    const item = record(p.item)
    if (entry.type === 'turn_context' && text(p.model)) currentModel = text(p.model)
    if (p.type === 'task_started') startTime = ts
    if (p.type === 'task_complete') {
      completed = true
      endTime = ts
      if (typeof p.duration_ms === 'number') durationMs = number(p.duration_ms)
    }
    const base = { spanId: `transcript-${serial++}`, durationMs: 0, durationKnown: false, isError: false, timestamp: ts }
    if (entry.type === 'response_item') {
      if (content && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
        const body = text(p.content)
        if (body) messages.push({ modern: true, body, entry: { ...base, type: 'message', label: p.role === 'user' ? 'You' : text(p.phase).startsWith('final') ? 'Answer' : 'Assistant', role: p.role, action: text(p.phase), responseText: field(body) } })
      }
      if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        const id = text(p.call_id) || text(p.id) || base.spanId
        if (calls.has(id)) continue
        const input = text(p.input) || text(p.arguments) || JSON.stringify(p.action ?? {})
        const call: TimelineEntry = { ...base, type: 'tool', spanId: id, callId: id, label: text(p.name) || 'local_shell', ...(content ? { toolInput: field(input) } : {}) }
        calls.set(id, call)
        timeline.push(call)
      }
      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') {
        const call = calls.get(text(p.call_id))
        if (call) {
          call.durationMs = Math.max(0, Date.parse(ts) - Date.parse(call.timestamp)) || 0
          call.durationKnown = true
          if (content) call.fullResult = field(text(p.output) || JSON.stringify(p.output ?? ''))
        }
      }
    }
    if (content && entry.type === 'event_msg') {
      const legacy = p.type === 'user_message' || p.type === 'agent_message'
      if (legacy || (p.type === 'item_completed' && (item.type === 'UserMessage' || item.type === 'AgentMessage'))) {
        const body = legacy ? text(p.message) : text(item.content)
        const user = legacy ? p.type === 'user_message' : item.type === 'UserMessage'
        if (body) messages.push({ modern: false, body, entry: { ...base, type: 'message', label: user ? 'You' : 'Assistant', role: user ? 'user' : 'assistant', action: text(item.phase || p.phase), responseText: field(body) } })
      }
    }
    if (entry.type === 'event_msg' && p.type === 'item_completed' && item.type === 'CommandExecution') {
      const started = number(p.started_at_ms), finished = number(p.completed_at_ms)
      const id = text(item.id) || base.spanId
      if (!timeline.some(e => e.spanId === id)) timeline.push({
        ...base, type: 'tool', spanId: id, callId: id, label: 'Shell command', nested: true,
        timestamp: started > 0 ? new Date(started).toISOString() : ts,
        durationMs: Math.max(0, finished - started), durationKnown: started > 0 && finished >= started,
        isError: typeof item.exit_code === 'number' && item.exit_code !== 0,
        ...(content ? { toolInput: field(text(item.command)), fullResult: field(text(item.aggregated_output)), resultSummary: typeof item.exit_code === 'number' ? `Exit code ${item.exit_code}` : text(item.status) } : {}),
      })
    }
    let usage: RecordValue | undefined
    let responseId = ''
    if (entry.type === 'token_usage_record') {
      responseId = text(p.response_id) || JSON.stringify([ts, p.usage])
      if (!seenUsage.has(responseId)) { seenUsage.add(responseId); usage = record(p.usage) }
    } else if (!modernUsage && p.type === 'token_count') {
      const info = record(p.info)
      const key = JSON.stringify([info.last_token_usage, info.total_token_usage])
      if (key !== lastUsage && info.last_token_usage) usage = record(info.last_token_usage)
      lastUsage = key
    }
    if (usage) timeline.push({
      ...base, type: 'llm', label: currentModel, model: currentModel, requestId: responseId || undefined,
      action: 'Usage reported at completion', inputTokens: number(usage.input_tokens),
      cacheReadTokens: number(usage.cached_input_tokens), cacheCreateTokens: number(usage.cache_write_input_tokens),
      outputTokens: number(usage.output_tokens),
    })
  }
  // Match duplicate representations one-to-one, within the same timestamp window. A modern
  // prompt must not suppress a legacy answer, or a repeated message in a later turn.
  const unmatched = messages.filter(m => m.modern)
  for (const message of messages) {
    if (!message.modern) {
      const match = unmatched.findIndex(m => m.body === message.body && m.entry.role === message.entry.role && Math.abs(Date.parse(m.entry.timestamp) - Date.parse(message.entry.timestamp)) < 1000)
      if (match >= 0) { unmatched.splice(match, 1); continue }
    }
    timeline.push(message.entry)
  }
  timeline.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  return { timeline, startTime, endTime, durationMs, completed }
}

/** Preserve newer usage while the transcript file is still catching up with live exports. */
export function mergeCodexTimeline(transcript: TimelineEntry[], evidence: TimelineEntry[]): TimelineEntry[] {
  const localCalls = transcript.filter(e => e.type === 'llm')
  const liveCalls = evidence.filter(e => e.type === 'llm')
  const calls = localCalls.length >= liveCalls.length ? localCalls : liveCalls
  return [...transcript.filter(e => e.type !== 'llm'), ...calls.map((e, i) => {
    const supplement = e.requestId ? liveCalls.find(c => c.requestId === e.requestId) : liveCalls[i]
    return { ...e, ttft: e.ttft ?? supplement?.ttft }
  })].sort((a, b) => a.timestamp.localeCompare(b.timestamp))
}

export function loadCodexReplay(card: Pick<SessionSummaryCard, 'transcriptSource' | 'timeline' | 'model'>): TimelineEntry[] {
  if (!card.transcriptSource) return card.timeline
  const { filePath, start, end } = card.transcriptSource
  const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(line => line.trim())
  const entries = lines.slice(start, end).flatMap(line => { try { return [JSON.parse(line) as unknown] } catch { return [] } })
  const replay = parseCodexReplay(entries, card.model, true)
  return mergeCodexTimeline(replay.timeline, card.timeline)
}
