/**
 * dsh-plugin-knowledge — Host half.
 *
 * 职责:
 *  1. 知识条目文件系统存储层 (默认 $DSH_HOME/knowledge/)
 *  2. 4 个 AI Agent 工具 (kb_add / kb_search / kb_tree / kb_get)
 *  3. 自动分类器 (路径层级 + tags, LLM 可选)
 *  4. HTTP 路由 (供 browser panel 调用)
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// ─── 类型 ──────────────────────────────────────────────────────────

interface KBEntry {
  id: string
  title: string
  content: string
  tags: string[]
  path: string        // 层级路径, 如 "Project A/前端"
  kind: 'md' | 'json' | 'txt' | 'url'
  sourceRef?: string
  createdAt: string
  updatedAt: string
}

interface KBRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: any, res: any) => void
}

// ─── 存储层 ──────────────────────────────────────────────────────────

function kbHome(): string {
  const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'knowledge')
}

function entriesDir(): string {
  return path.join(kbHome(), 'entries')
}

function indexPath(): string {
  return path.join(kbHome(), 'index.json')
}

async function ensureStore(): Promise<void> {
  await fs.mkdir(entriesDir(), { recursive: true })
  try {
    await fs.access(indexPath())
  } catch {
    await fs.writeFile(indexPath(), JSON.stringify({ version: 1, entries: [] }), 'utf-8')
  }
}

async function loadIndex(): Promise<KBEntry[]> {
  await ensureStore()
  const raw = await fs.readFile(indexPath(), 'utf-8')
  const parsed = JSON.parse(raw)
  return parsed.entries as KBEntry[]
}

async function saveIndex(entries: KBEntry[]): Promise<void> {
  await fs.writeFile(indexPath(), JSON.stringify({ version: 1, entries }, null, 2), 'utf-8')
}

function sanitizeName(s: string): string {
  return s.replace(/[\\/:*?"<>|\n\r\t]/g, '-').trim() || 'untitled'
}

function entryFilePath(id: string): string {
  return path.join(entriesDir(), `${id}.json`)
}

async function readEntry(id: string): Promise<KBEntry | null> {
  try {
    const raw = await fs.readFile(entryFilePath(id), 'utf-8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

async function writeEntry(entry: KBEntry): Promise<void> {
  await fs.mkdir(entriesDir(), { recursive: true })
  await fs.writeFile(entryFilePath(entry.id), JSON.stringify(entry, null, 2), 'utf-8')
}

async function deleteEntry(id: string): Promise<void> {
  try { await fs.unlink(entryFilePath(id)) } catch { /* noop */ }
}

// ─── 自动分类器 ──────────────────────────────────────────────────────

function classifySuggest(
  title: string,
  content: string,
  tags: string[] | undefined,
  hintPath: string | undefined,
  settings: KBSettings,
): { path: string; tags: string[] } {
  // 用户给了明确路径就直接用
  if (hintPath && hintPath.trim()) {
    return { path: hintPath.trim().replace(/^\/+|\/+$/g, ''), tags: tags ?? [] }
  }
  // 自动归类总开关关闭 → 一律进「未分类」
  if (!settings.autoClassify) {
    return { path: '未分类', tags: tags ?? [] }
  }
  // 有 tags 就用第一个 tag 作为顶层分类
  if (tags && tags.length > 0) {
    const main = tags[0].replace(/^#+/, '').trim()
    return { path: main, tags }
  }
  // 兜底: 按内容简单关键词分类
  const lower = content.slice(0, 500).toLowerCase()
  const titleLower = title.toLowerCase()
  const body = titleLower + ' ' + lower

  const rules: [string, RegExp][] = [
    ['编程', /code|代码|函数|class|import|bug|npm|pnpm|git|编译|变量|接口/i],
    ['产品', /product|需求|prd|用户|市场|竞品|运营|功能|产品/i],
    ['设计', /design|ui|ux|figma|配色|交互|视觉|布局/i],
    ['研究', /research|论文|paper|survey|调研|报告|分析|数据|结论/i],
    ['会议', /meeting|会议|纪要|讨论|结论|decision|action item/i],
    ['学习', /learn|学习|教程|tutorial|指南|笔记|note/i],
  ]
  for (const [folder, re] of rules) {
    if (re.test(body)) {
      return { path: folder, tags: [] }
    }
  }
  return { path: '未分类', tags: [] }
}

// ─── 配置项 ──────────────────────────────────────────────────────────

interface KBSettings {
  /** 自动归类总开关: 关闭后新增条目一律进「未分类」 */
  autoClassify: boolean
  /** 用 LLM 判断归类, 失败自动回退关键词规则 */
  llmClassify: boolean
  /** 会话结束时自动摘要入库 */
  autoSummary: boolean
  llmProvider: string
  llmModel: string
}

const DEFAULT_SETTINGS: KBSettings = {
  autoClassify: true,
  llmClassify: false,
  autoSummary: false,
  llmProvider: '',
  llmModel: '',
}

function settingsPath(): string {
  return path.join(kbHome(), 'settings.json')
}

async function loadSettings(): Promise<KBSettings> {
  try {
    const raw = await fs.readFile(settingsPath(), 'utf-8')
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function saveSettings(patch: Partial<KBSettings>): Promise<KBSettings> {
  const next = { ...(await loadSettings()), ...patch }
  await fs.mkdir(kbHome(), { recursive: true })
  await fs.writeFile(settingsPath(), JSON.stringify(next, null, 2), 'utf-8')
  return next
}

// ─── LLM 辅助 ────────────────────────────────────────────────────────

interface LlmLike {
  listProviders?: () => { id: string; name: string }[]
  listModels?: (provider: string) => Promise<{ id: string; name: string }[]>
  prepareCall: (cfg: any, signal?: AbortSignal) => Promise<{
    config: any
    stream: (options: any) => AsyncIterable<any>
  }>
}

function getLlm(ctx: Context): LlmLike | undefined {
  const get = (ctx as any).get
  if (typeof get !== 'function') return undefined
  return get.call(ctx, 'llm') as LlmLike | undefined
}

/** 一次性的纯文本 LLM 调用; 任何失败都返回 null, 由调用方回退 */
async function llmText(
  ctx: Context,
  settings: KBSettings,
  system: string,
  user: string,
  maxTokens = 300,
): Promise<string | null> {
  try {
    if (!settings.llmProvider || !settings.llmModel) return null
    const llm = getLlm(ctx)
    if (!llm?.prepareCall) { console.error('[knowledge-base] llm service unavailable'); return null }
    const prepared = await llm.prepareCall({
      provider: settings.llmProvider,
      model: settings.llmModel,
      maxTokens,
      reasoningEffort: 'off',
    } as any)
    const options = {
      ...prepared.config,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
    }
    let out = ''
    for await (const chunk of prepared.stream(options)) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
      if (out.length > 4000) break
    }
    return out.trim() || null
  } catch (e: any) {
    console.error('[knowledge-base] llmText failed:', e?.message ?? e)
    return null
  }
}

/** 让模型从已有层级里挑一个; 失败返回 null */
async function llmClassifyPath(
  ctx: Context,
  settings: KBSettings,
  title: string,
  content: string,
): Promise<string | null> {
  const existing = Array.from(new Set((await loadIndex()).map(e => e.path)))
    .filter(p => p && p !== '未分类')
  const system =
    'You are a knowledge-base filing assistant. Choose the single best folder for the note.\n' +
    'Rules:\n' +
    '- Prefer an existing folder ONLY when it is genuinely a good fit.\n' +
    '- Never answer 未分类 / Uncategorized; if nothing fits, propose a concrete new folder.\n' +
    '- Folder name: 2-6 Chinese characters or a short English word; at most 2 levels joined by "/".\n' +
    '- Answer with the folder path only, no quotes, no explanation.'
  const user =
    'Existing folders:\n' + (existing.length ? existing.map(f => '- ' + f).join('\n') : '(none)') +
    '\n\nNote title: ' + title + '\n\nNote content (truncated):\n' + content.slice(0, 1200)
  const raw = await llmText(ctx, settings, system, user, 300)
  if (!raw) return null
  const cleaned = raw.split('\n')[0]
    .replace(/^[`"'\s]+|[`"'\s]+$/g, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/[:：].*$/, '')
    .trim()
  if (!cleaned || cleaned.length > 60) return null
  return cleaned
}

/** 统一的归类入口: 显式路径 > 总开关 > LLM > 关键词规则 */
async function resolvePath(
  ctx: Context,
  settings: KBSettings,
  title: string,
  content: string,
  tags: string[] | undefined,
  hintPath: string | undefined,
): Promise<{ path: string; tags: string[] }> {
  if (!hintPath && settings.autoClassify && settings.llmClassify) {
    const byLlm = await llmClassifyPath(ctx, settings, title, content)
    if (byLlm) return { path: byLlm, tags: tags ?? [] }
  }
  return classifySuggest(title, content, tags, hintPath, settings)
}

// 运行期共享状态 (apply 时填充)
let pluginCtx: Context | undefined
let pluginSettings: KBSettings = { ...DEFAULT_SETTINGS }

// ─── 工具定义 ────────────────────────────────────────────────────────

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

// helper: 简化 ContentBlock 构造
function textBlock(text: string) {
  // ContentBlock 的 Native 文本块 — 用 as const 让 TypeScript 推断字面量类型
  return [{ type: 'text' as const, text }]
}

// kb_add
const kb_add = defineTool({
  name: 'kb_add',
  description:
    'Add a knowledge entry into the hierarchical knowledge base. ' +
    'Automatically classifies content into folders. Use when you learned something useful that should be remembered for later.',
  parameters: {
    title: { type: 'string', description: 'Short title of the knowledge entry (required)', required: true },
    content: { type: 'string', description: 'The main content, markdown or plain text (required)', required: true },
    path: {
      type: 'string',
      description:
        'Optional target folder path like "Projects/MyProject/Frontend". ' +
        'If omitted, auto-classification picks one. Non-existent folders are created automatically.',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional hashtags or keywords for later filtering, e.g. ["typescript", "frontend"].',
    },
    source_ref: { type: 'string', description: 'Optional source reference: URL, file path, or citation.' },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        id: { type: 'string' },
        path: { type: 'string' },
        title: { type: 'string' },
        message: { type: 'string' },
      },
      additionalProperties: false,
    },
    render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
  },
  async execute(args: any, _exec: ToolRunContext) {
    try {
      const { path: clsPath, tags: clsTags } = await resolvePath(
        pluginCtx as Context, pluginSettings,
        args.title, args.content, args.tags, args.path,
      )
      const id = 'kb-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
      const now = new Date().toISOString()
      const entry: KBEntry = {
        id,
        title: sanitizeName(args.title).slice(0, 200),
        content: args.content,
        tags: clsTags,
        path: clsPath,
        kind: 'md',
        sourceRef: args.source_ref,
        createdAt: now,
        updatedAt: now,
      }
      await writeEntry(entry)
      const index = await loadIndex()
      index.push({ id, title: entry.title, path: clsPath, tags: clsTags, createdAt: now, updatedAt: now } as any)
      // index.json 只存元数据, 详细内容在单文件里
      index.length = 0
      const full = await loadIndex()
      full.push({ ...entry, content: undefined as any })
      await saveIndex(full)
      return {
        success: true, id, path: clsPath, title: entry.title,
        message: `Knowledge entry added under "${clsPath}". Use kb_get(id) to read full content.`,
      }
    } catch (err: any) {
      return { success: false, id: '', path: '', title: args.title ?? '', message: `Error: ${err.message}` }
    }
  },
})

// kb_search
const kb_search = defineTool({
  name: 'kb_search',
  description:
    'Search the knowledge base by keywords. Matches title, tags, and content. Returns a list of matching entries with their paths. Use when you need to recall something previously stored.',
  parameters: {
    query: { type: 'string', description: 'Search keyword or phrase. Case-insensitive match.', required: true },
    path: { type: 'string', description: 'Optional: restrict search to a folder and its subfolders.' },
    limit: { type: 'integer', description: 'Maximum results to return. Default 20.', default: 20 },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        total: { type: 'integer' },
        matches: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              path: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              snippet: { type: 'string' },
              updatedAt: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
  },
  async execute(args: any, _exec: ToolRunContext) {
    const all = await loadIndex()
    const q = (args.query as string).toLowerCase()
    const limit = (args.limit as number) ?? 20
    const pathFilter = args.path as string | undefined

    const hits: any[] = []
    for (const meta of all) {
      if (pathFilter && !meta.path.startsWith(pathFilter)) continue
      const entry = await readEntry(meta.id)
      if (!entry) continue
      const hay = `${entry.title}\n${entry.tags.join(' ')}\n${entry.content}`.toLowerCase()
      const idx = hay.indexOf(q)
      if (idx >= 0) {
        const snippet = entry.content.slice(Math.max(0, idx - 40), idx + 120).replace(/\n/g, ' ')
        hits.push({
          id: entry.id,
          title: entry.title,
          path: entry.path,
          tags: entry.tags,
          snippet: idx >= 40 ? '…' + snippet : snippet,
          updatedAt: entry.updatedAt,
        })
        if (hits.length >= limit) break
      }
    }
    return { total: hits.length, matches: hits }
  },
})

// kb_get
const kb_get = defineTool({
  name: 'kb_get',
  description: 'Read a full knowledge entry by its id. Use when kb_search gave you an id and you want the full content.',
  parameters: {
    id: { type: 'string', description: 'The entry id returned by kb_search or kb_add.', required: true },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        found: { type: 'boolean' },
        id: { type: 'string' },
        title: { type: 'string' },
        path: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        content: { type: 'string' },
        sourceRef: { type: 'string' },
        createdAt: { type: 'string' },
        updatedAt: { type: 'string' },
        error: { type: 'string' },
      },
      additionalProperties: false,
    },
    render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
  },
  async execute(args: any, _exec: ToolRunContext) {
    const entry = await readEntry(args.id)
    if (!entry) {
      return { found: false, id: args.id, title: '', path: '', tags: [], content: '', sourceRef: '', createdAt: '', updatedAt: '', error: 'Entry not found' }
    }
    return {
      found: true,
      id: entry.id,
      title: entry.title,
      path: entry.path,
      tags: entry.tags,
      content: entry.content,
      sourceRef: entry.sourceRef ?? '',
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      error: '',
    }
  },
})

// kb_tree
const kb_tree = defineTool({
  name: 'kb_tree',
  description:
    'List the folder tree of the knowledge base, optionally limited to a sub-path. ' +
    'Shows folder structure and entry counts so you know where to put or find things.',
  parameters: {
    path: { type: 'string', description: 'Optional sub-path to show, e.g. "Projects". If omitted, shows root.' },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        totalEntries: { type: 'integer' },
        folders: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              name: { type: 'string' },
              count: { type: 'integer' },
            },
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
  },
  async execute(args: any, _exec: ToolRunContext) {
    const all = await loadIndex()
    const rootFilter = args.path as string | undefined
    const filtered = rootFilter ? all.filter(e => e.path.startsWith(rootFilter)) : all

    const folders = new Map<string, number>()
    for (const e of filtered) {
      const segments = e.path.split('/').filter(Boolean)
      // 收集每个层级
      for (let i = 1; i <= segments.length; i++) {
        const p = segments.slice(0, i).join('/')
        folders.set(p, (folders.get(p) ?? 0) + 1)
      }
    }
    const folderList = [...folders.entries()]
      .map(([p, c]) => {
        const name = p.split('/').pop() ?? p
        return { path: p, name, count: c }
      })
      .sort((a, b) => a.path.localeCompare(b.path))

    return {
      root: rootFilter ?? '(root)',
      totalEntries: filtered.length,
      folders: folderList,
    }
  },
})

// ─── HTTP 路由 (供 browser panel 调用) ────────────────────────────────

function registerRoutes(register: (r: KBRoute) => () => void) {
  const api = '/knowledge-base/api'
  // 直接往 res 写 JSON, 不返回高阶函数
  const send = (res: any, body: unknown, code = 200) => {
    const buf = Buffer.from(JSON.stringify(body), 'utf-8')
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': buf.length,
    })
    res.end(buf)
  }

  // GET  /tree?path=xxx
  register({
    kind: 'exact', path: api + '/tree',
    handler: async (req: any, res: any) => {
      try {
        const url = new URL(req.url, 'http://localhost')
        const pathFilter = url.searchParams.get('path') ?? undefined
        const all = await loadIndex()
        const filtered = pathFilter ? all.filter(e => e.path.startsWith(pathFilter)) : all
        const folders = new Map<string, number>()
        for (const e of filtered) {
          const segs = e.path.split('/').filter(Boolean)
          for (let i = 1; i <= segs.length; i++) {
            const p = segs.slice(0, i).join('/')
            folders.set(p, (folders.get(p) ?? 0) + 1)
          }
        }
        const children = new Map<string, string[]>()
        for (const p of folders.keys()) {
          const parent = p.includes('/') ? p.split('/').slice(0, -1).join('/') : ''
          if (!children.has(parent)) children.set(parent, [])
          children.get(parent)!.push(p)
        }
        const rootPath = pathFilter ?? ''
        const tree = children.get(rootPath)?.sort() ?? []
        const nodes = tree.map(p => ({
          path: p,
          name: p.split('/').pop()!,
          count: folders.get(p) ?? 0,
          hasChildren: (children.get(p) ?? []).length > 0,
        }))
        send(res, { root: rootPath || '(root)', total: filtered.length, nodes })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 500) }
    },
  })

  // GET  /items?path=xxx
  register({
    kind: 'exact', path: api + '/items',
    handler: async (req: any, res: any) => {
      try {
        const url = new URL(req.url, 'http://localhost')
        const target = url.searchParams.get('path') ?? ''
        const all = await loadIndex()
        const items = all.filter(e => e.path === target)
        send(res, { path: target || '(root)', items })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 500) }
    },
  })

  // POST /add
  register({
    kind: 'exact', path: api + '/add',
    handler: async (req: any, res: any) => {
      try {
        const body = await readJsonBody(req)
        const { path: clsPath, tags } = await resolvePath(
          pluginCtx as Context, pluginSettings,
          body.title ?? '', body.content ?? '', body.tags, body.path,
        )
        const id = 'kb-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
        const now = new Date().toISOString()
        const entry: KBEntry = {
          id, title: sanitizeName(body.title ?? 'untitled').slice(0, 200),
          content: body.content ?? '', tags, path: clsPath,
          kind: 'md', sourceRef: body.sourceRef, createdAt: now, updatedAt: now,
        }
        await writeEntry(entry)
        const idx = await loadIndex()
        idx.push({ id, title: entry.title, path: clsPath, tags, createdAt: now, updatedAt: now, sourceRef: body.sourceRef } as any)
        await saveIndex(idx)
        send(res, { ok: true, id, path: clsPath, title: entry.title })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 400) }
    },
  })

  // GET  /get?id=xxx
  register({
    kind: 'exact', path: api + '/get',
    handler: async (req: any, res: any) => {
      try {
        const url = new URL(req.url, 'http://localhost')
        const id = url.searchParams.get('id') ?? ''
        const entry = await readEntry(id)
        if (!entry) { send(res, { ok: false, error: 'not found' }, 404); return }
        send(res, { ok: true, entry })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 500) }
    },
  })

  // POST /update
  register({
    kind: 'exact', path: api + '/update',
    handler: async (req: any, res: any) => {
      try {
        const body = await readJsonBody(req)
        const entry = await readEntry(body.id)
        if (!entry) { send(res, { ok: false, error: 'not found' }, 404); return }
        if (body.title !== undefined) entry.title = body.title
        if (body.content !== undefined) entry.content = body.content
        if (body.path !== undefined) entry.path = body.path
        if (body.tags !== undefined) entry.tags = body.tags
        entry.updatedAt = new Date().toISOString()
        await writeEntry(entry)
        const idx = await loadIndex()
        const i = idx.findIndex(e => e.id === entry.id)
        if (i >= 0) idx[i] = { ...idx[i], title: entry.title, path: entry.path, tags: entry.tags, updatedAt: entry.updatedAt } as any
        await saveIndex(idx)
        send(res, { ok: true, id: entry.id })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 500) }
    },
  })

  // POST /delete
  register({
    kind: 'exact', path: api + '/delete',
    handler: async (req: any, res: any) => {
      try {
        const body = await readJsonBody(req)
        await deleteEntry(body.id)
        const idx = (await loadIndex()).filter(e => e.id !== body.id)
        await saveIndex(idx)
        send(res, { ok: true })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 500) }
    },
  })

  // POST /upload — multipart/form-data, 支持多文件
  register({
    kind: 'exact', path: api + '/upload',
    handler: async (req: any, res: any) => {
      try {
        const { fields, files } = await parseMultipart(req)
        const results: any[] = []
        for (const f of files) {
          const kind = detectKind(f.name)
          const content = extractText(f.data, kind)
          const baseName = path.basename(f.name, path.extname(f.name))
          const { path: clsPath, tags } = await resolvePath(
            pluginCtx as Context, pluginSettings,
            baseName, content,
            fields.tags ? fields.tags.split(',').map(s => s.trim()).filter(Boolean) : undefined,
            fields.path || undefined,
          )
          const id = 'kb-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
          const now = new Date().toISOString()
          const entry: KBEntry = {
            id, title: sanitizeName(baseName).slice(0, 200), content, tags, path: clsPath,
            kind, sourceRef: f.name, createdAt: now, updatedAt: now,
          }
          await writeEntry(entry)
          const idx = await loadIndex()
          idx.push({ id, title: entry.title, path: clsPath, tags, createdAt: now, updatedAt: now, sourceRef: f.name } as any)
          await saveIndex(idx)
          results.push({ id, title: entry.title, path: clsPath, size: f.data.length, kind })
        }
        send(res, { ok: true, count: results.length, entries: results })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 400) }
    },
  })

  // GET  /search?q=xxx
  register({
    kind: 'exact', path: api + '/search',
    handler: async (req: any, res: any) => {
      try {
        const url = new URL(req.url, 'http://localhost')
        const q = (url.searchParams.get('q') ?? '').toLowerCase()
        const limit = parseInt(url.searchParams.get('limit') ?? '20', 10) || 20
        const all = await loadIndex()
        const hits: any[] = []
        for (const meta of all) {
          const entry = await readEntry(meta.id)
          if (!entry) continue
          const hay = `${entry.title}\n${entry.tags.join(' ')}\n${entry.content}`.toLowerCase()
          const idx = hay.indexOf(q)
          if (idx >= 0) {
            const snip = entry.content.slice(Math.max(0, idx - 30), idx + 100).replace(/\n/g, ' ')
            hits.push({
              id: entry.id, title: entry.title, path: entry.path, tags: entry.tags,
              snippet: idx >= 30 ? '…' + snip : snip, updatedAt: entry.updatedAt,
            })
            if (hits.length >= limit) break
          }
        }
        send(res, { total: hits.length, matches: hits })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 500) }
    },
  })

  // GET  /meta
  register({
    kind: 'exact', path: api + '/meta',
    handler: async (_req: any, res: any) => {
      try {
        const all = await loadIndex()
        send(res, { ok: true, storeDir: entriesDir(), total: all.length })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 500) }
    },
  })

  // GET/POST /settings
  register({
    kind: 'exact', path: api + '/settings',
    handler: async (req: any, res: any) => {
      try {
        if ((req.method ?? 'GET').toUpperCase() === 'POST') {
          const body = await readJsonBody(req)
          const patch: Partial<KBSettings> = {}
          if (typeof body.autoClassify === 'boolean') patch.autoClassify = body.autoClassify
          if (typeof body.llmClassify === 'boolean') patch.llmClassify = body.llmClassify
          if (typeof body.autoSummary === 'boolean') patch.autoSummary = body.autoSummary
          if (typeof body.llmProvider === 'string') patch.llmProvider = body.llmProvider
          if (typeof body.llmModel === 'string') patch.llmModel = body.llmModel
          pluginSettings = await saveSettings(patch)
          send(res, { ok: true, settings: pluginSettings })
          return
        }
        const settings = await loadSettings()
        pluginSettings = settings
        send(res, { ok: true, settings })
      } catch (err: any) { send(res, { ok: false, error: err.message }, 400) }
    },
  })

  // GET  /llm-models — 供面板选择模型
  register({
    kind: 'exact', path: api + '/llm-models',
    handler: async (_req: any, res: any) => {
      try {
        const llm = pluginCtx ? getLlm(pluginCtx) : undefined
        if (!llm?.listProviders) { send(res, { ok: true, providers: [], models: [] }); return }
        const providers = llm.listProviders() ?? []
        const models: { provider: string; id: string; name: string }[] = []
        for (const p of providers) {
          try {
            const list = await llm.listModels?.(p.id)
            for (const m of list ?? []) models.push({ provider: p.id, id: m.id, name: m.name ?? m.id })
          } catch { /* 单个 provider 拉取失败忽略 */ }
        }
        send(res, { ok: true, providers, models })
      } catch (err: any) { send(res, { ok: true, providers: [], models: [] }) }
    },
  })
}

function readJsonBody(req: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8')
      try { resolve(raw ? JSON.parse(raw) : {}) } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

// ─── multipart/form-data 解析 (简单版, 支持文本字段 + 文件) ────────

interface UploadedFile {
  name: string          // 原始文件名
  mime: string
  data: Buffer
  field: string
}

interface MultipartResult {
  fields: Record<string, string>
  files: UploadedFile[]
}

function parseMultipart(req: any): Promise<MultipartResult> {
  return new Promise((resolve, reject) => {
    const contentType: string = req.headers['content-type'] || ''
    const m = contentType.match(/boundary=(.+)$/)
    if (!m) { reject(new Error('no boundary')); return }
    const boundary = Buffer.from('--' + m[1], 'ascii')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      const parts: [number, number][] = [] // 每个 boundary 片段的 [start, end) 在 buf 里的位置
      let offset = 0
      // 找所有 boundary 位置
      while (true) {
        const idx = buf.indexOf(boundary, offset)
        if (idx < 0) break
        const after = idx + boundary.length
        // boundary 后可能是 -- 结束符 或 CRLF
        if (buf[after] === 0x2d && buf[after + 1] === 0x2d) break  // "--" = 结束
        const start = after + 2  // 跳过 CRLF
        let end = buf.indexOf(boundary, after)
        if (end < 0) break
        // 去掉末尾 CRLF (body 结束到下一个 boundary 之间的 \r\n)
        let bodyEnd = end
        if (buf[bodyEnd - 2] === 0x0d && buf[bodyEnd - 1] === 0x0a) bodyEnd -= 2
        parts.push([start, bodyEnd])
        offset = end
      }

      const fields: Record<string, string> = {}
      const files: UploadedFile[] = []

      for (const [ps, pe] of parts) {
        const partBuf = buf.subarray(ps, pe)
        // 在 part 里找 \r\n\r\n 分隔 header 和 body
        const headerEnd = partBuf.indexOf(Buffer.from('\r\n\r\n', 'ascii'))
        if (headerEnd < 0) continue
        const headerBuf = partBuf.subarray(0, headerEnd)
        const bodyBuf = partBuf.subarray(headerEnd + 4)
        const header = headerBuf.toString('utf-8')

        const nameMatch = header.match(/name="([^"]+)"/)
        if (!nameMatch) continue
        const field = nameMatch[1]

        const fileMatch = header.match(/filename="([^"]*)"/)
        if (fileMatch) {
          const mimeMatch = header.match(/Content-Type:\s*([^\r\n]+)/)
          const mime = mimeMatch?.[1]?.trim() ?? 'application/octet-stream'
          // filename 可能是 RFC 5987 编码的 filename*=UTF-8''...
          let filename = fileMatch[1]
          const utf8m = header.match(/filename\*=UTF-8''([^;\r\n]+)/i)
          if (utf8m) {
            filename = decodeURIComponent(utf8m[1])
          }
          files.push({ name: filename || 'file', mime, data: Buffer.from(bodyBuf), field })
        } else {
          fields[field] = bodyBuf.toString('utf-8')
        }
      }
      resolve({ fields, files })
    })
    req.on('error', reject)
  })
}

// 从文件名推断内容类型 kind
function detectKind(filename: string): KBEntry['kind'] {
  const ext = path.extname(filename).toLowerCase()
  if (['.json'].includes(ext)) return 'json'
  if (['.md', '.markdown'].includes(ext)) return 'md'
  return 'txt'
}

// 读取文本内容 (尽力而为, 二进制文件返回空串 + 提示)
function extractText(buf: Buffer, kind: KBEntry['kind']): string {
  const mimeSniff = buf.subarray(0, 4).toString('hex')
  // 简单判断: 前 4 字节里如果有 NULL 字节且不是文本常见开头, 视为二进制
  if (buf.length >= 4 && (buf[0] === 0 || buf[1] === 0 || buf[2] === 0 || buf[3] === 0)) {
    return `[二进制文件, 未解析内容] (${buf.length} bytes)`
  }
  if (kind === 'json') {
    try {
      // 试试 pretty print
      const obj = JSON.parse(buf.toString('utf-8'))
      return JSON.stringify(obj, null, 2)
    } catch {
      return buf.toString('utf-8')
    }
  }
  return buf.toString('utf-8')
}

// ─── 会话自动摘要 ────────────────────────────────────────────────────

/** 从消息对象里尽力抽取纯文本 */
function messageText(msg: any): string {
  const out: string[] = []
  const content = msg?.content
  if (typeof content === 'string') out.push(content)
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (b && typeof b.text === 'string') out.push(b.text)
    }
  }
  return out.join('\n').trim()
}

function collectConversation(session: any): { role: string; text: string }[] {
  const turns: { role: string; text: string }[] = []
  try {
    const surface = session?.surface
    const events: any[] = Array.isArray(surface?.events) ? surface.events : []
    const messages = surface?.messages
    for (const ev of events) {
      const msg = messages?.get?.(ev?.seq) ?? ev?.data?.message ?? ev?.message
      if (!msg) continue
      const role = msg.role === 'assistant' ? 'assistant' : msg.role === 'user' ? 'user' : ''
      if (!role) continue
      const text = messageText(msg)
      if (text) turns.push({ role, text })
    }
  } catch { /* 读不到会话内容就跳过 */ }
  return turns
}

async function summarizeSession(ctx: Context, session: any, log: any): Promise<void> {
  try {
    const settings = await loadSettings()
    if (!settings.autoSummary) return
    const turns = collectConversation(session)
    if (turns.length < 2) return

    const convo = turns
      .slice(-30)
      .map(t => `${t.role === 'user' ? '用户' : '助手'}: ${t.text.slice(0, 1200)}`)
      .join('\n')
    if (convo.length < 200) return

    const system =
      '你是一个知识库整理助手。请把下面这段对话压缩成一条可复用的知识条目。' +
      '只输出 Markdown 正文，不要额外解释。正文结构：一句话结论，然后 2-5 条要点，最后如有必要列出待办或引用。'
    const body = await llmText(ctx, settings, system, convo, 700)
    if (!body) return

    const title = turns.find(t => t.role === 'user')?.text.slice(0, 60).replace(/\s+/g, ' ') ?? '会话摘要'
    const { path: clsPath } = await resolvePath(ctx, settings, title, body, undefined, undefined)

    const id = 'kb-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
    const now = new Date().toISOString()
    const entry: KBEntry = {
      id,
      title: sanitizeName('[摘要] ' + title).slice(0, 200),
      content: body,
      tags: ['会话摘要'],
      path: clsPath,
      kind: 'md',
      sourceRef: session?.id ? `session:${session.id}` : undefined,
      createdAt: now,
      updatedAt: now,
    }
    await writeEntry(entry)
    const idx = await loadIndex()
    idx.push({ id, title: entry.title, path: clsPath, tags: entry.tags, createdAt: now, updatedAt: now, sourceRef: entry.sourceRef } as any)
    await saveIndex(idx)
    log?.info?.('[knowledge-base] 会话摘要已入库: ' + entry.title)
  } catch (err: any) {
    log?.error?.('[knowledge-base] 自动摘要失败: ' + (err?.message ?? err))
  }
}

// ─── 主入口 ──────────────────────────────────────────────────────────

export const name = 'knowledge-base'
export const inject = ['webServer']

type WebServer = { register: (spec: KBRoute) => () => void }
type ToolsSvc = { register: (def: any, options?: any) => () => void }

export function apply(ctx: Context) {
  console.log('[knowledge-base] apply() called — HELLO WORLD')
  pluginCtx = ctx
  const ws = (ctx as unknown as { webServer: WebServer }).webServer
  // 用 ctx.get() 动态获取 tools, 避免 inject 声明 (tools 服务稍后才加载)
  const getTools = () => ctx.get('tools') as ToolsSvc | undefined
  const log = ctx.logger?.('knowledge-base') ?? console

  // 加载配置项
  loadSettings().then(s => { pluginSettings = s }).catch(() => { /* 用默认值 */ })

  // 自动摘要: 会话销毁时把对话浓缩成一条知识
  ctx.effect(() => {
    const anyCtx = ctx as any
    if (typeof anyCtx.on !== 'function') return () => {}
    const dispose = anyCtx.on('session/disposed', (session: any) => {
      void summarizeSession(ctx, session, log)
    })
    return () => { try { dispose?.() } catch { /* noop */ } }
  }, 'knowledge-base: auto summary')

  // 确保存储目录存在
  ensureStore().then(() => log.info?.('[knowledge-base] store ready at ' + entriesDir())).catch(e => log.error?.('[knowledge-base] store init failed', e))

  // 注册 HTTP 路由
  ctx.effect(() => {
    const disposers: (() => void)[] = []
    registerRoutes((spec) => {
      const d = ws.register(spec)
      disposers.push(d)
      return d
    })
    log.info?.('[knowledge-base] HTTP routes registered under /knowledge-base/api/*')
    return () => { for (const d of disposers) { try { d() } catch { /* noop */ } } }
  }, 'knowledge-base: http routes')

  // 注册 4 个工具 (动态获取 tools 服务)
  ctx.effect(() => {
    const tools = getTools()
    if (!tools) {
      console.log('[knowledge-base] tools service not available yet, will retry via HMR or reload')
      return () => {}
    }
    const disposers = [
      tools.register(kb_add),
      tools.register(kb_search),
      tools.register(kb_get),
      tools.register(kb_tree),
    ]
    log.info?.('[knowledge-base] 4 tools registered: kb_add / kb_search / kb_get / kb_tree')
    return () => { for (const d of disposers) { try { d() } catch { /* noop */ } } }
  }, 'knowledge-base: tools')
}
