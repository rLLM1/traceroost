import { useState } from 'preact/hooks'
import type { SessionSummaryCard, TimelineEntry } from '../types'
import { calcEntryCostUsd, calcSessionCostUsd, lookupRates, PRICING_LAST_UPDATED } from '../pricing'
import { formatMs } from '../utils'

const block = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:480px;overflow:auto;padding:12px;border:1px solid var(--border);border-radius:6px;background:var(--bg);font-size:12px;line-height:1.6'
const count = (value: number) => value.toLocaleString('en-US')
const money = (value: number) => '$' + value.toFixed(5)

export function Replay({ sess, timeline }: { sess: SessionSummaryCard; timeline: TimelineEntry[] }) {
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(false)
  const hasAssistantMessages = timeline.some(e => e.type === 'message' && e.role === 'assistant')
  const events = timeline.filter(e => e.type === 'message' || e.type === 'user_input' || e.type === 'tool' || (e.type === 'llm' && e.responseText && !hasAssistantMessages))
  const visible = events.filter(e => !query || [e.label, e.responseText, e.toolInput, e.fullResult].join('\n').toLowerCase().includes(query.toLowerCase()))
  function download() {
    const body = events.map(e => `${e.timestamp}  ${e.label}${e.nested ? ' (inside tool execution)' : ''}\n${e.responseText ?? ''}${e.toolInput ? '\nINPUT\n' + e.toolInput : ''}${e.fullResult ? '\nRESULT\n' + e.fullResult : ''}`).join('\n\n---\n\n')
    const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a'); a.href = url; a.download = `replay-${sess.sessionId}.txt`; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return <div style="max-width:1100px;margin:auto">
    <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:12px">
      <input aria-label="Search replay" placeholder="Find text, commands, or results" value={query} onInput={e => setQuery(e.currentTarget.value)} style="flex:1;min-width:220px;padding:8px" />
      <button onClick={() => setExpanded(!expanded)}>{expanded ? 'Collapse tools' : 'Expand tools'}</button>
      <button onClick={download} disabled={!events.length}>Download replay</button>
    </div>
    <p style="color:var(--muted);font-size:12px;line-height:1.6">
      {sess.hasTranscript ? sess.source === 'antigravity' ? 'Prompts, answers and tool output from the local Antigravity transcript. Tool-output records appear separately with their source step numbers because this source has no reliable call IDs for pairing parallel calls with results. Source truncation is marked below.' : 'Prompts, assistant messages and tool results from the local Codex transcript. Nested commands are shown separately and do not add to the model tool-call count.' : 'Only the recorded events are available for this trace. A local transcript is needed to recover missing conversation text and tool results.'}
    </p>
    {!events.some(e => (e.type === 'message' && e.role === 'user') || e.type === 'user_input') && sess.userRequest && <section><h3>You</h3><pre style={block}>{sess.userRequest}</pre></section>}
    {visible.map(e => <section key={e.spanId} style={`margin:16px 0;padding:14px;border:1px solid var(--border);border-left:3px solid ${e.isError ? 'var(--vscode-errorForeground)' : e.role === 'user' ? 'var(--accent)' : 'var(--border)'};border-radius:8px;${e.nested ? 'margin-left:24px' : ''}`}>
      <div style="display:flex;justify-content:space-between;gap:12px;margin-bottom:8px;font-size:12px">
        <strong>{e.type === 'tool' ? (e.label === 'exec' ? 'Code execution' : e.label) : e.type === 'llm' ? 'Assistant' : e.label}{e.nested ? ' · nested command' : ''}</strong>
        <span style="color:var(--muted)">{e.timestamp ? new Date(e.timestamp).toLocaleTimeString() : ''}{e.type === 'tool' && e.durationKnown !== false ? ' · ' + formatMs(e.durationMs) : ''}</span>
      </div>
      {e.type === 'tool' ? <details open={expanded}>
        <summary style="cursor:pointer;white-space:pre-wrap;overflow-wrap:anywhere">{(e.toolInput || 'Arguments were not captured').slice(0, 160)}{(e.toolInput?.length ?? 0) > 160 ? '…' : ''}</summary>
        <h4>Input</h4><pre style={block}>{e.toolInput || 'Not recorded'}</pre>
        <h4>Result {e.resultSummary ? `(${e.resultSummary})` : ''}</h4><pre style={block}>{e.fullResult ?? (sess.source === 'antigravity' ? 'Available tool output is listed in separate records below; this source does not identify which call each result belongs to.' : sess.transcriptComplete ? 'Not recorded' : 'Waiting for result')}</pre>
      </details> : <pre style={block}>{e.responseText}</pre>}
      {e.outputTruncated && <p style="color:var(--muted);font-size:12px">{sess.source === 'antigravity' ? 'Antigravity marked this content as truncated in its local transcript.' : 'OTel exported a truncated result. The complete result was not available in this source.'}</p>}
    </section>)}
    {visible.length === 0 && <p>{query ? 'No matching events.' : 'No replay events recorded yet.'}</p>}
  </div>
}

export function UsageBreakdown({ sess, timeline }: { sess: SessionSummaryCard; timeline: TimelineEntry[] }) {
  const calls = timeline.filter(e => e.type === 'llm' && ((e.inputTokens ?? 0) > 0 || (e.outputTokens ?? 0) > 0))
  const fresh = Math.max(0, sess.inputTokens - sess.cacheReadTokens - sess.cacheCreateTokens)
  const models = [...new Set(calls.map(e => e.model || sess.model))]
  if (!models.length) models.push(sess.model)
  const unknown = models.some(model => !lookupRates(model))
  const cell = 'padding:9px 12px;text-align:right;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums'
  return <div style="max-width:1100px;margin:auto;line-height:1.6">
    <h3>What this turn used</h3>
    <p><strong>{count(fresh)}</strong> uncached input + <strong>{count(sess.cacheReadTokens)}</strong> cached input{sess.cacheCreateTokens ? ` + ${count(sess.cacheCreateTokens)} cache-write input` : ''} → <strong>{count(sess.outputTokens)}</strong> output tokens across <strong>{count(sess.totalLlmCalls)}</strong> model calls.</p>
    <p>Input is summed across calls. Earlier conversation, instructions, tool definitions and results can be sent again, so this is not a count of unique text or instruction-file size. Cached input is included in total input and charged at its cache rate in this estimate.</p>
    <p><strong>{unknown ? 'Full cost unavailable: a model has no configured rate.' : `Estimated API-equivalent cost: ${money(calcSessionCostUsd({ ...sess, timeline }))}`}</strong><br />This estimate uses standard API list rates, not your subscription charge or an invoice. Rates come from TraceRoost’s pricing table dated {PRICING_LAST_UPDATED} (<a href="https://github.com/traceroost/core/blob/v1.3.1/src/pricing.ts" target="_blank" rel="noreferrer">pricing table and sources</a>); account discounts and service-tier adjustments are not applied.</p>
    <div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr>{['Model call', 'Uncached input', 'Cached input', 'Cache writes', 'Output', 'Estimated cost'].map(t => <th style={cell}>{t}</th>)}</tr></thead>
      <tbody>{calls.map((e, i) => <tr key={e.spanId}>
        <td style={cell}>{i + 1} · {e.model || sess.model}</td>
        <td style={cell}>{count(Math.max(0, (e.inputTokens ?? 0) - (e.cacheReadTokens ?? 0) - (e.cacheCreateTokens ?? 0)))}</td>
        <td style={cell}>{count(e.cacheReadTokens ?? 0)}</td><td style={cell}>{count(e.cacheCreateTokens ?? 0)}</td><td style={cell}>{count(e.outputTokens ?? 0)}</td>
        <td style={cell}>{lookupRates(e.model || sess.model) ? money(calcEntryCostUsd(e, sess.model)) : 'Unknown rate'}</td>
      </tr>)}</tbody>
    </table></div>
    <h4>Rates used (USD per million tokens)</h4>
    {models.map(model => { const r = lookupRates(model); return <p key={model}><strong>{model}</strong>: {r ? `uncached $${r.inputPerMTok}, cached $${r.cacheReadPerMTok}, cache writes $${r.cacheWritePerMTok}, output $${r.outputPerMTok}.` : 'No configured rate.'}{r?.longContextThresholdTokens ? ` Above ${count(r.longContextThresholdTokens)} input tokens in one call, that model’s long-context tier applies.` : ''}</p> })}
    <p style="color:var(--muted)">{sess.source === 'antigravity' ? 'Recorded event span' : 'Turn duration'}: {formatMs(sess.durationMs)}{sess.source === 'antigravity' ? ', based on transcript timestamps; it may include idle time and omit work after the last recorded event.' : sess.transcriptComplete && sess.source === 'codex' ? ', from Codex’s recorded start and completion.' : ', based on available events; the turn may still be running.'} Model-call latency is shown only where measured. A completion event with no start time does not mean the model took less than 1 ms.</p>
  </div>
}
