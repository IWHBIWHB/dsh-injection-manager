// A copy-paste health report about what this request is actually injecting.
//
// The panel answers the question for someone who already opened it; this report
// is the same answer as text, so it can go into a chat, an issue or a message
// without screenshots. It is deliberately honest about the two meters: the host
// reports its own token numbers and this plugin reports a measured class-based
// estimate, and they do not always agree.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { formatTokens } from './measure.js'

let cachedVersion

/** Version of this plugin, read from its own package.json (best effort). */
export function pluginVersion() {
  if (cachedVersion !== undefined) return cachedVersion
  try {
    const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
    cachedVersion = typeof manifest.version === 'string' ? manifest.version : null
  } catch {
    cachedVersion = null
  }
  return cachedVersion
}

export function resetPluginVersionCache() {
  cachedVersion = undefined
}

/**
 * Compare the host's own tool-token figure with this plugin's estimate for the
 * same tool schemas. Both describe the same thing, so a large gap is a real
 * signal: the host meter is documented to be optimistic on CJK/JSON content
 * (deepseek-harness discussion #13906), and that meter drives compaction.
 */
export function compareMeters(hostTools, ourTools) {
  const host = Number(hostTools)
  const ours = Number(ourTools)
  if (!Number.isFinite(host) || !Number.isFinite(ours) || host <= 0 || ours <= 0) return null
  const ratio = ours / host
  const level = ratio >= 1.5 ? 'host-optimistic' : ratio <= 0.67 ? 'host-pessimistic' : 'close'
  return { host: Math.round(host), ours: Math.round(ours), ratio: Math.round(ratio * 100) / 100, level }
}

const LEVEL_TEXT = {
  close: '两边口径接近',
  'host-optimistic': '宿主读数偏小（可能偏乐观）',
  'host-pessimistic': '宿主读数偏大（偏保守）',
}

const CHANNEL_LABEL = {
  sections: '提示词段落',
  contexts: '运行时上下文',
  skills: '技能条目',
  tools: '工具 schema',
  instructions: '工作区规则',
}

function fmtDate(now) {
  const d = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function ownersOf(entry, limit) {
  const groups = new Map()
  const push = (surface, row) => {
    if (row === null || typeof row !== 'object') return
    const owner = typeof row.owner === 'string' && row.owner.length > 0 ? row.owner : '（来源未收录）'
    const key = owner
    const current = groups.get(key) ?? { owner, items: 0, tokens: 0, surfaces: new Set() }
    current.items += 1
    current.tokens += Number(row.tokens) || 0
    current.surfaces.add(surface)
    groups.set(key, current)
  }
  if (entry !== null && typeof entry === 'object') {
    for (const row of entry.tools ?? []) push('tool', row)
    for (const row of entry.sections ?? []) push('section', row)
    for (const row of entry.contexts ?? []) push('context', row)
  }
  return [...groups.values()]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, limit)
    .map((row) => ({
      owner: row.owner,
      items: row.items,
      tokens: row.tokens,
      surface: row.surfaces.has('tool') ? 'tool' : row.surfaces.has('section') ? 'section' : 'context',
    }))
}

/**
 * Build the Markdown report. `snapshot` is the live snapshot (buildSnapshot),
 * `ledgerEntry` is the newest captured request record (or null), `now` is a
 * timestamp for reproducibility in tests.
 */
export function buildReport({ snapshot, ledgerEntry, now = Date.now() }) {
  const channels = Array.isArray(snapshot?.channels) ? snapshot.channels : []
  const channelRow = (id) => channels.find((row) => row.id === id)
  const tools = channelRow('tools')
  const hostBreakdown = snapshot?.context?.breakdown ?? null
  const comparison = compareMeters(hostBreakdown?.tools, tools?.tokens)
  const totals = snapshot?.totals ?? {}
  const host = snapshot?.host ?? {}
  const lines = []

  lines.push('# 上下文注入体检')
  lines.push('')
  lines.push(`- 生成时间：${fmtDate(now)}`)
  lines.push(`- 插件：dsh-injection-manager ${pluginVersion() ?? 'version unknown'}`)
  lines.push(`- 宿主：DSH ${host.version ?? 'unknown'}（本插件按 ${host.tested ?? '0.2.2'} 测试）`)
  if (snapshot?.agent?.id) lines.push(`- 会话：${snapshot.agent.id}`)
  lines.push('')

  lines.push('## 这次请求注入了什么')
  lines.push('')
  lines.push(`- 构成：${channels
    .filter((row) => row.id !== 'instructions')
    .map((row) => `${CHANNEL_LABEL[row.id] ?? row.id} ${row.count}`)
    .join(' · ')}`)
  const instructionRow = channelRow('instructions')
  if (instructionRow !== undefined) lines.push(`- 工作区规则：${instructionRow.chars} 字符（宿主直接注入，只读）`)
  lines.push(`- 估算体量：≈${formatTokens(totals.tokens ?? 0)} token / ${(totals.chars ?? 0).toLocaleString('en-US')} 字符（按字符类别实测的估算，不是分词器）`)
  lines.push(
    `- 按通道：${channels
      .filter((row) => row.count > 0)
      .map((row) => `${CHANNEL_LABEL[row.id] ?? row.id} ${formatTokens(row.tokens)}`)
      .join(' · ')}`,
  )
  if ((totals.savableTokens ?? 0) > 0) {
    lines.push(`- 可关闭项：≈${formatTokens(totals.savableTokens)} token（占 ${totals.savablePercent ?? 0}%），开关在侧栏「上下文注入」→「管理」`)
  }
  lines.push('')

  const owners = ownersOf(ledgerEntry, 3)
  if (owners.length > 0) {
    lines.push('## 最大来源（按估算 token）')
    lines.push('')
    owners.forEach((row, index) => {
      lines.push(`${index + 1}. ${row.owner}：${row.items} 项，≈${formatTokens(row.tokens)} token`)
    })
    lines.push('')
  }

  lines.push('## 两种口径')
  lines.push('')
  if (comparison === null) {
    lines.push('- 宿主这次没有给出工具部分的读数，只保留本插件估算。')
  } else {
    const direction = comparison.ratio >= 1 ? '高于' : '低于'
    lines.push(`- 工具 schema：宿主 ${formatTokens(comparison.host)}，本插件 ${formatTokens(comparison.ours)}（本插件${direction}宿主 ${Math.abs(Math.round((comparison.ratio - 1) * 100))}%，${LEVEL_TEXT[comparison.level]}）`)
    if (comparison.level === 'host-optimistic') {
      lines.push('- 提示：宿主 token 表对中文 / JSON 内容偏乐观，压缩判断可能偏晚；上游讨论 deepseek-harness#13906 有实测数据。')
    }
  }
  const context = snapshot?.context ?? {}
  if (Number.isFinite(context.occupancy)) {
    lines.push(`- 窗口占用：${context.occupancy}%（宿主口径）${Number.isFinite(context.window) ? `，窗口 ${formatTokens(context.window)}` : ''}`)
  }
  lines.push('')

  lines.push('## 边界')
  lines.push('')
  lines.push('- 台账只记录插件启动之后的请求；token 是估算，不是计费口径。')
  lines.push('- 面板「台账」页可以回看每次请求的逐项归属与精确原文。')
  lines.push('')

  const text = lines.join('\n')
  const summary = `注入估算 ≈${formatTokens(totals.tokens ?? 0)} token；工具 ${tools?.count ?? 0} 个（≈${formatTokens(tools?.tokens ?? 0)}）${
    comparison === null ? '' : `；宿主工具读数 ${formatTokens(comparison.host)}（${LEVEL_TEXT[comparison.level]}）`
  }。`
  return { text, summary, comparison }
}

/** One-line hint for card/text output; null when the two meters agree. */
export function comparisonHint(comparison) {
  if (comparison === null || comparison.level === 'close') return null
  const direction = comparison.ratio >= 1 ? '高于' : '低于'
  return `两种口径不一致：工具 schema 宿主 ${formatTokens(comparison.host)}，本插件 ${formatTokens(comparison.ours)}（本插件${direction}宿主 ${Math.abs(Math.round((comparison.ratio - 1) * 100))}%）——${LEVEL_TEXT[comparison.level]}。`
}
