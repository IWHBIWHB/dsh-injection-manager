// The copy-paste report and the two-meter comparison: both are pure enough to
// test without a host, and the report is what ends up quoted in issues.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'injection-report-'))
process.env.DSH_HOME = home
process.env.DSH_AGENTS_HOME = join(home, 'agents')

const { buildReport, compareMeters, comparisonHint, pluginVersion } = await import('../lib/report.js')
const { createTool } = await import('../index.js')

test('compare: close numbers stay quiet, a big gap in either direction is named', () => {
  const close = compareMeters(8000, 7600)
  assert.equal(close.level, 'close')
  assert.equal(comparisonHint(close), null)

  const optimistic = compareMeters(8000, 13000)
  assert.equal(optimistic.level, 'host-optimistic')
  assert.equal(optimistic.ratio, 1.63)
  assert.match(comparisonHint(optimistic), /宿主读数偏小/)

  const pessimistic = compareMeters(8000, 4000)
  assert.equal(pessimistic.level, 'host-pessimistic')
  assert.match(comparisonHint(pessimistic), /偏保守/)

  // either side missing -> no claim at all
  assert.equal(compareMeters(undefined, 100), null)
  assert.equal(compareMeters(0, 100), null)
  assert.equal(compareMeters(100, 0), null)
})

test('report: carries the composition, the largest sources and the meter gap', () => {
  const snapshot = {
    agent: { id: 'session-report' },
    host: { version: '0.2.2-rc.5', tested: '0.2.2' },
    channels: [
      { id: 'sections', count: 24, chars: 10525, tokens: 2637, savableTokens: 400 },
      { id: 'contexts', count: 8, chars: 696, tokens: 174, savableTokens: 20 },
      { id: 'skills', count: 40, chars: 3288, tokens: 700, savableTokens: 120 },
      { id: 'tools', count: 33, chars: 38739, tokens: 9500, savableTokens: 3000 },
      { id: 'instructions', count: 1, chars: 2482, tokens: 400, savableTokens: 0 },
    ],
    context: { window: 1000000, occupancy: 59.8, breakdown: { system: 2400, tools: 6000, messages: 2000, total: 10400 } },
    totals: { chars: 55730, tokens: 13411, savableTokens: 3540, savablePercent: 26.4 },
  }
  const ledgerEntry = {
    tools: [
      { owner: 'MCP server "rea"', tokens: 4200 },
      { owner: 'MCP server "rea"', tokens: 900 },
      { owner: 'dsh-tool-fs', tokens: 1200 },
      { owner: 'dsh-tool-jobs', tokens: 300 },
    ],
    sections: [{ owner: 'dsh-system-prompt', tokens: 120 }],
    contexts: [],
  }
  const report = buildReport({ snapshot, ledgerEntry, now: 1796000000000 })
  assert.match(report.text, /^# 上下文注入体检/)
  assert.match(report.text, /## 这次请求注入了什么/)
  assert.match(report.text, /提示词段落 24 · 运行时上下文 8 · 技能条目 40 · 工具 schema 33/)
  assert.match(report.text, /可关闭项/)
  assert.match(report.text, /## 最大来源（按估算 token）/)
  assert.match(report.text, /1\. MCP server "rea"：2 项/)
  assert.match(report.text, /## 两种口径/)
  assert.match(report.text, /本插件高于宿主/)
  assert.match(report.text, /偏晚/)
  assert.match(report.text, /## 边界/)
  assert.equal(report.comparison.level, 'host-optimistic')
  assert.match(report.summary, /注入估算/)
  assert.match(report.summary, /宿主工具读数/)
})

test('report: without a host breakdown it says so instead of inventing numbers', () => {
  const snapshot = {
    host: { version: null, tested: '0.2.2' },
    channels: [{ id: 'tools', count: 2, chars: 40, tokens: 12, savableTokens: 6 }],
    context: {},
    totals: { chars: 40, tokens: 12, savableTokens: 6, savablePercent: 50 },
  }
  const report = buildReport({ snapshot, ledgerEntry: null, now: 1796000000000 })
  assert.equal(report.comparison, null)
  assert.match(report.text, /宿主这次没有给出工具部分的读数/)
  assert.equal(report.text.includes('## 最大来源'), false)
})

test('report: the tool exposes the report mode with markdown text', async () => {
  const ctx = {
    workingDirectory: { ensure: async () => home, defaultDirectory: home },
    systemPrompt: {
      assemble: async () => ({
        sections: [{ name: 'harness:identity', order: -1000, text: 'You are an agent.' }],
        contexts: [{ name: 'working-directory:current', order: 100, text: 'cwd', required: true }],
      }),
    },
    skills: { snapshot: async () => ({ complete: true, skills: [] }) },
    tools: { schemas: () => [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }] },
    agents: { get: () => undefined, currentInitiator: () => undefined, list: () => [] },
    get: () => undefined,
  }
  const agent = { id: 'session-report', session: {} }
  const tool = createTool(ctx)
  const result = await tool.execute({ report: true }, { agent })
  assert.equal(result.ok, true)
  assert.match(result.report, /^# 上下文注入体检/)
  assert.match(result.report, /## 这次请求注入了什么/)
  assert.ok(typeof result.summary === 'string' && result.summary.length > 0)
  assert.match(result.note, /估算/)
  // The host renders tool results through output.render(); a render that only
  // knows card/text silently produced empty output in a real instance.
  const rendered = tool.output.render({ report: true }, result)
  assert.equal(Array.isArray(rendered), true)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /^# 上下文注入体检/)
  // Unknown shapes still render as JSON rather than nothing.
  const fallback = tool.output.render({}, { ok: true, items: [{ name: 'read' }] })
  assert.match(fallback[0].text, /"items"/)
})

test('report: pluginVersion reads a semver from the package manifest', () => {
  const version = pluginVersion()
  assert.match(String(version), /^\d+\.\d+\.\d+/)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
})
