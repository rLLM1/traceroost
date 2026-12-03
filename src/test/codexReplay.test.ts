import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseCodexReplay, loadCodexReplay } from '../codexReplay'
import { LogReader } from '../logReader'
import { mergeCardsByKey } from '../claudeConversation'

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 30, 12, 0, seconds)).toISOString()
const event = (seconds: number, type: string, payload: object) => ({ timestamp: at(seconds), type, payload })
const usage = (seconds: number, id: string, input: number, cached: number, output: number) => event(seconds, 'token_usage_record', { response_id: id, usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } })
const records = [
  event(0, 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
  event(0, 'turn_context', { turn_id: 'turn-1', model: 'gpt-6-astra', cwd: '/tmp' }),
  event(1, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Check the collector.' }] }),
  event(1, 'event_msg', { type: 'item_completed', turn_id: 'turn-1', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Check the collector.' }] } }),
  event(2, 'response_item', { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking now.' }] }),
  event(3, 'response_item', { type: 'reasoning', summary: [{ text: 'private reasoning must not appear' }] }),
  event(4, 'response_item', { type: 'custom_tool_call', call_id: 'outer', name: 'exec', input: 'await tools.exec_command({cmd: "echo healthy"})' }),
  usage(5, 'r1', 84163, 84096, 733),
  usage(5, 'r1', 84163, 84096, 733),
  event(6, 'event_msg', { type: 'item_completed', started_at_ms: Date.parse(at(4)), completed_at_ms: Date.parse(at(6)), item: { type: 'CommandExecution', id: 'inner', command: 'echo healthy', aggregated_output: 'healthy\n' + 'x'.repeat(4000), exit_code: 0 } }),
  event(6, 'response_item', { type: 'custom_tool_call_output', call_id: 'outer', output: 'healthy\n' + 'y'.repeat(4000) }),
  event(7, 'response_item', { type: 'message', role: 'assistant', phase: 'final', content: [{ type: 'output_text', text: 'The collector is healthy.' }] }),
  usage(7, 'r2', 86101, 84864, 92),
  event(7, 'event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 86101, cached_input_tokens: 84864, output_tokens: 92 }, total_token_usage: { input_tokens: 999999, cached_input_tokens: 900000, output_tokens: 9000 } } }),
  event(8, 'event_msg', { type: 'task_complete', duration_ms: 8000 }),
  event(300, 'event_msg', { type: 'turn_aborted' }),
]

suite('Codex readable replay', () => {
  test('mixed message formats retain missing answers without repeating mirrored prompts', () => {
    const replay = parseCodexReplay([
      event(0, 'response_item', { type: 'message', role: 'user', content: [{ text: 'Again' }] }),
      event(0, 'event_msg', { type: 'user_message', message: 'Again' }),
      event(1, 'event_msg', { type: 'agent_message', message: 'Legacy answer' }),
      event(2, 'event_msg', { type: 'item_completed', item: { type: 'AgentMessage', content: [{ text: 'New answer' }] } }),
      event(3, 'event_msg', { type: 'user_message', message: 'Again' }),
    ], 'model', true)
    assert.deepStrictEqual(replay.timeline.map(e => e.responseText), ['Again', 'Legacy answer', 'New answer', 'Again'])
  })

  test('a lagging transcript cannot replace newer live usage or mark a running turn complete', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traceroost-lag-'))
    try {
      const file = path.join(dir, 'rollout.jsonl')
      fs.writeFileSync(file, records.map(e => JSON.stringify(e)).join('\n'))
      const full = new LogReader().parseFile(file, 'codex')[0].card
      fs.writeFileSync(file, records.slice(0, 8).map(e => JSON.stringify(e)).join('\n'))
      const lagging = new LogReader().parseFile(file, 'codex')[0].card
      const live = { ...full, dataSource: 'otel' as const }
      const merged = mergeCardsByKey([live], [lagging])[0]
      assert.strictEqual(merged.totalLlmCalls, 2)
      assert.strictEqual(merged.inputTokens, full.inputTokens)
      assert.strictEqual(merged.cacheHitRate, full.cacheHitRate)
      assert.strictEqual(merged.durationMs, full.durationMs)
      assert.strictEqual(merged.transcriptComplete, false)
      assert.strictEqual(loadCodexReplay(merged).filter(e => e.type === 'llm').length, 2)
      const caughtUp = mergeCardsByKey([live], [full])[0]
      assert.strictEqual(caughtUp.timeline.filter(e => e.type === 'llm').length, 2)
      assert.strictEqual(caughtUp.transcriptComplete, true)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  test('one model call and one nested command retain their full recorded inputs/results', () => {
    const replay = parseCodexReplay(records, 'gpt-6-astra', true)
    assert.strictEqual(replay.durationMs, 8000)
    assert.strictEqual(replay.completed, true)
    const tools = replay.timeline.filter(e => e.type === 'tool')
    assert.strictEqual(tools.filter(e => !e.nested).length, 1)
    assert.strictEqual(tools.filter(e => e.nested).length, 1)
    assert.ok(tools.every(e => e.fullResult!.length > 4000))
    assert.strictEqual(tools[0].durationMs, 2000)
    const messages = replay.timeline.filter(e => e.type === 'message')
    assert.deepStrictEqual(messages.map(e => e.responseText), ['Check the collector.', 'Checking now.', 'The collector is healthy.'])
    assert.ok(!JSON.stringify(replay).includes('private reasoning'))
  })

  test('modern per-response usage is deduplicated and not added to token_count again', () => {
    const calls = parseCodexReplay(records, 'gpt-6-astra').timeline.filter(e => e.type === 'llm')
    assert.strictEqual(calls.length, 2)
    assert.strictEqual(calls.reduce((n, e) => n + e.inputTokens!, 0), 170264)
    assert.strictEqual(calls.reduce((n, e) => n + e.cacheReadTokens!, 0), 168960)
    assert.strictEqual(calls.reduce((n, e) => n + e.outputTokens!, 0), 825)
    assert.ok(calls.every(e => e.durationKnown === false), 'completion timestamps cannot establish latency')
  })

  test('summary parsing does not retain message or tool-result bodies', () => {
    const replay = parseCodexReplay(records, 'gpt-6-astra')
    assert.ok(replay.timeline.every(e => !e.responseText && !e.fullResult && !e.toolInput))
  })

  test('older message events remain readable and model changes stay attached to usage', () => {
    const replay = parseCodexReplay([
      event(0, 'event_msg', { type: 'user_message', message: 'Hello' }),
      usage(1, 'old', 10, 0, 1),
      event(2, 'turn_context', { model: 'second-model' }),
      usage(3, 'new', 20, 10, 2),
      event(4, 'event_msg', { type: 'agent_message', message: 'Done' }),
    ], 'first-model', true)
    assert.deepStrictEqual(replay.timeline.filter(e => e.type === 'message').map(e => e.responseText), ['Hello', 'Done'])
    assert.deepStrictEqual(replay.timeline.filter(e => e.type === 'llm').map(e => e.model), ['first-model', 'second-model'])
  })

  test('the log/OTel join keeps transcript counts, duration and usage; content loads lazily', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'traceroost-replay-'))
    try {
      const file = path.join(dir, 'rollout.jsonl')
      fs.writeFileSync(file, records.map(e => JSON.stringify(e)).join('\n') + '\n')
      const log = new LogReader().parseFile(file, 'codex')[0].card
      const otel = { ...log, dataSource: 'otel' as const, sourceRank: 3, durationMs: 320000, totalToolCalls: 9, timeline: [] }
      const merged = mergeCardsByKey([otel], [log])[0]
      assert.strictEqual(merged.totalToolCalls, 1)
      assert.strictEqual(merged.durationMs, 8000)
      assert.strictEqual(merged.inputTokens, 170264)
      assert.strictEqual(merged.outputTokens, 825)
      assert.strictEqual(merged.dataSource, 'otel')
      assert.ok(loadCodexReplay(merged).some(e => e.responseText === 'The collector is healthy.'))
      assert.strictEqual(otel.totalToolCalls, 9, 'merge never mutates its inputs')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
})
