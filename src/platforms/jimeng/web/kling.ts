import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { CatbusError } from '../../../core/errors.js'
import type { HandlerContext as Ctx } from '../../../core/registry.js'

const execute = promisify(execFile)
const id = z.string().min(1).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/)
const uuid = z.string().uuid()
const amount = z.number().int().nonnegative()
const envelope = z.object({ schemaVersion: z.literal('2'), ok: z.literal(true), data: z.object({}).passthrough() })

// Never propagate child errors: Node includes argv (including the approval) and both streams.
export const canvas = {
  async call(argv: string[], signal: AbortSignal): Promise<unknown> {
    try {
      const { stdout } = await execute('dreamina-canvas', argv, { signal, timeout: 60_000, maxBuffer: 8 << 20, windowsHide: true })
      return JSON.parse(stdout)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new CatbusError('ERROR', '请安装 dreamina-canvas 1.6.1')
      throw new CatbusError('UPSTREAM', '画布 CLI 调用失败，请检查画布授权和参数')
    }
  },
}

function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new CatbusError('UPSTREAM', '画布返回格式异常，已停止')
  return result.data
}

async function session(ctx: Ctx) {
  const profile = ctx.account
  if (!profile || !id.safeParse(profile).success) throw new CatbusError('USAGE', '请指定有效的画布同名账号')
  const call = async (...args: string[]) => {
    const argv = ['--profile', profile, '--format', 'json', '--non-interactive', ...args]
    return checked(envelope, await canvas.call(argv, ctx.signal)).data
  }
  const auth = await call('auth', 'status')
  if (auth.loggedIn !== true || auth.profile !== profile || auth.region !== 'cn') {
    throw new CatbusError('AUTH_REQUIRED', '可灵暂不可用：请检查与 Catbus 账号同名的即梦画布 profile 授权')
  }
  return call
}

const video = z.object({
  type: z.string(), model: z.string(), displayName: z.string().optional(),
  modes: z.array(z.object({ name: z.string() })),
})
const brand = /^(?:kling|可灵)(?=$|[\s._-]|\d|v\d)/i

async function discover(ctx: Ctx) {
  const call = await session(ctx)
  const data = await call('model', 'ls', '--type', 'video', '--refresh')
  if (data.staleFetchedAt != null) throw new CatbusError('UPSTREAM', '可灵暂不可用：画布仅返回了过期模型目录')
  const items = checked(z.array(video), data.items)
  // The CLI resolves aliases too. Only forward an unambiguous canonical video ID.
  const ids = new Set<string>()
  const duplicates = new Set<string>()
  for (const item of items) {
    if (ids.has(item.model)) duplicates.add(item.model)
    ids.add(item.model)
  }
  const models = items.filter((m) => {
    if (m.type !== 'video' || duplicates.has(m.model) || !id.safeParse(m.model).success) return false
    if (!m.modes.some((mode) => mode.name.trim())) return false
    const name = m.displayName?.trim()
    if (name && !brand.test(name)) return false
    return brand.test(name || m.model) && !/seedance|豆包/i.test(m.model + ' ' + (name ?? ''))
  })
  return { call, models }
}

export async function klingModels(ctx: Ctx) {
  const { models } = await discover(ctx)
  return {
    available: models.length > 0,
    models: models.map((m) => ({ model: m.model, name: m.displayName ?? m.model, modes: m.modes.map((v) => v.name) })),
  }
}

function projectArgs(ctx: Ctx) {
  const project = ctx.args.project
  if (!project || !uuid.safeParse(project).success) throw new CatbusError('USAGE', '需要项目 UUID')
  return ['--project-id', project]
}

async function selected(ctx: Ctx) {
  const { call, models } = await discover(ctx)
  const matches = models.filter((m) => m.model === ctx.args.model)
  if (matches.length !== 1) throw new CatbusError('UNSUPPORTED', '当前画布账号没有该可灵视频模型，请用 kling models 核对完整 ID')
  return { call, model: matches[0]! }
}

export async function klingDraft(ctx: Ctx) {
  const { call, model } = await selected(ctx)
  if (!model.modes.some((m) => m.name === 't2v')) throw new CatbusError('UNSUPPORTED', '该模型没有文生视频模式')
  const save = ctx.options.save === true
  const data = await call('node', 'create', 'video', ...projectArgs(ctx), '--mode', 't2v', '--model', model.model,
    '--prompt', ctx.args.prompt!, ...(save ? [] : ['--dry-run']))
  if (!save) return { model: model.model, node_id: null, dry_run: true }
  const node = checked(z.object({ nodeId: id, generation: z.object({ model: z.literal(model.model) }) }), data.node)
  return { model: model.model, node_id: node.nodeId, dry_run: false }
}

async function estimate(ctx: Ctx) {
  const { call, model } = await selected(ctx)
  const node = ctx.args.node
  if (!node || !id.safeParse(node).success) throw new CatbusError('USAGE', '需要单个节点 ID')
  const args = [...projectArgs(ctx), '--node-id', node]
  const checkNode = async () => {
    const data = await call('node', 'show', ...args)
    const [entry] = checked(z.tuple([z.object({
      nodeId: z.literal(node), node: z.object({ nodeId: z.literal(node), type: z.literal('video'), generation: z.object({ model: z.string() }) }),
    })]), data.nodes)
    if (entry.node.generation.model !== model.model) throw new CatbusError('UNSUPPORTED', '节点模型与指定的可灵模型不一致')
    return checked(amount, data.draftVersion)
  }
  const version = await checkNode()
  const data = await call('node', 'quote', ...args)
  const [item] = checked(z.tuple([z.object({
    nodeId: z.literal(node), maxCredits: amount, error: z.null().optional(), generationDiff: z.array(z.unknown()).max(0).optional(),
  })]), data.items)
  if (data.draftVersion !== version || item.maxCredits !== data.totalMaxCredits || data.confirmable === false) {
    throw new CatbusError('UPSTREAM', '草稿已变更或无法确认报价')
  }
  return { call, args, checkNode, version, credits: item.maxCredits }
}

export async function klingQuote(ctx: Ctx) {
  const { credits, version } = await estimate(ctx)
  return { max_credits: credits, draft_version: version }
}

function submission(ctx: Ctx) {
  const submit = ctx.args.submit
  if (!submit || !uuid.safeParse(submit).success) throw new CatbusError('USAGE', '需要提交 UUID')
  return submit
}

export async function klingSubmit(ctx: Ctx) {
  const submit = submission(ctx)
  const ceiling = ctx.options.ceiling
  if (typeof ceiling !== 'number' || !amount.safeParse(ceiling).success) throw new CatbusError('USAGE', '需要明确的积分上限')
  const { call, args, credits, version, checkNode } = await estimate(ctx)
  if (version !== ctx.options.draftVersion || credits > ceiling) throw new CatbusError('CONFIRM_REQUIRED', '版本已变更或超出积分上限，请重新报价')
  const approval = await call('node', 'confirm', ...args, '--credit-ceiling', String(ceiling))
  const grant = checked(z.string().min(1), approval.creditConfirmationToken)
  if (approval.creditCeiling !== ceiling || await checkNode() !== version) throw new CatbusError('CONFIRM_REQUIRED', '批准上限或草稿已变化')
  try {
    const data = await call('node', 'run', ...args, '--submit-id', submit, '--credit-token', grant)
    const [item] = checked(z.tuple([z.object({
      nodeId: z.literal(ctx.args.node!), submitId: z.literal(submit), state: id, error: z.null().optional(),
    })]), data.items)
    return { submit_id: submit, state: item.state }
  } catch {
    throw new CatbusError('UPSTREAM', '提交结果未确认，请用原提交 UUID 查询 kling status，切勿重复提交')
  }
}

export async function klingStatus(ctx: Ctx) {
  const call = await session(ctx)
  const data = await call('operation', 'status', submission(ctx), ...projectArgs(ctx))
  return { state: checked(id, data.state) }
}
