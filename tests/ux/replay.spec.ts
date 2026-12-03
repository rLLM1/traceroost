import { test, expect } from '@playwright/test'
import { sessions } from './fixtures'

for (const source of ['codex', 'antigravity']) {
  test(`${source}: replay exposes recorded content and explains usage`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const timestamp = new Date().toISOString()
    const base = { durationMs: 0, durationKnown: false, isError: false, timestamp }
    const timeline = [
      { ...base, type: 'message', spanId: 'prompt', role: 'user', label: 'You', responseText: 'Inspect the sample file' },
      { ...base, type: 'tool', spanId: 'call', label: 'read_file', toolInput: '{"path":"sample.txt"}', fullResult: 'UNIQUE_RESULT_TEXT' },
      { ...base, type: 'message', spanId: 'answer', role: 'assistant', label: 'Answer', responseText: 'The sample is healthy.' },
      { ...base, type: 'llm', spanId: 'usage', label: 'gpt-5', model: 'gpt-5', inputTokens: 1000, cacheReadTokens: 900, outputTokens: 20 },
    ]
    const session = { ...sessions[0], source, model: 'gpt-5', hasTranscript: true, transcriptComplete: true, userRequest: 'Inspect the sample file',
      inputTokens: 1000, cacheReadTokens: 900, outputTokens: 20, totalLlmCalls: 1, totalToolCalls: 1, timeline: [] }
    await page.goto('/')
    await page.locator('#sessions-content').waitFor()
    await page.evaluate(session => window.postMessage({ type: 'update', sessionSummary: { sessions: [session] } }, '*'), session)
    await page.locator('button.trace-expand').first().click()
    await page.evaluate(({ id, timeline }) => window.postMessage({ type: 'sessionDetail', sessionId: id, timeline }, '*'), { id: session.sessionId, timeline })
    await expect(page.getByText('The sample is healthy.', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Expand tools', exact: true }).click()
    await expect(page.getByText('UNIQUE_RESULT_TEXT', { exact: true })).toBeVisible()
    await page.getByRole('textbox', { name: 'Search replay' }).fill('UNIQUE_RESULT_TEXT')
    await expect(page.getByText('The sample is healthy.', { exact: true })).toHaveCount(0)
    await page.getByRole('textbox', { name: 'Search replay' }).clear()
    await page.getByRole('tab', { name: 'Tokens & cost', exact: true }).click()
    await expect(page.getByText('100', { exact: true }).first()).toBeVisible()
    await expect(page.getByText(/not your subscription charge or an invoice/)).toBeVisible()
    await expect(page.getByText(/not a count of unique text or instruction-file size/)).toBeVisible()
    expect(errors).toEqual([])
  })
}

test('a transcript turn without tools explains its scope and links to the other turns', async ({ page }) => {
  const plain = { ...sessions[0], source: 'codex', dataSource: 'log', hasTranscript: true, transcriptComplete: true,
    conversationId: 'conversation', totalToolCalls: 0, toolCounts: {}, userRequest: 'Explain the result' }
  const withTools = { ...plain, sessionId: 'with-tools', traceId: 'with-tools', startTime: sessions[1].startTime,
    totalToolCalls: 2, toolCounts: { exec: 2 }, userRequest: 'Run the checks' }
  const unrelated = { ...sessions[2], sessionId: 'unrelated', userRequest: 'Unrelated request' }
  await page.goto('/')
  await page.locator('#sessions-content').waitFor()
  await page.evaluate(sessions => window.postMessage({ type: 'update', sessionSummary: { sessions } }, '*'), [plain, withTools, unrelated])
  const row = page.locator('tr.trace-row', { hasText: 'Explain the result' })
  await row.locator('button.trace-expand').click()
  await page.getByRole('tab', { name: 'Tools', exact: true }).click()
  const panel = page.getByRole('tabpanel')
  await expect(panel).toContainText('No tool calls recorded in this turn.')
  await expect(panel).toContainText('Tool calls are counted separately for each turn.')
  await expect(panel.getByRole('button', { name: 'Configuring OTel ingestion' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Show conversation (2 traces)', exact: true }).click()
  await expect(page.locator('tr.trace-row')).toHaveCount(2)
  await expect(page.locator('tr.trace-row', { hasText: 'Unrelated request' })).toHaveCount(0)
  await row.locator('button.trace-expand').click()
  await page.locator('tr.trace-row', { hasText: 'Run the checks' }).locator('button.trace-expand').click()
  await page.getByRole('tab', { name: 'Tools (2)', exact: true }).click()
  await expect(page.getByRole('img', { name: /Tool calls, 2 in total/ })).toBeVisible()
})
