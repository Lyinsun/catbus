import { readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { CatbusError } from '../../../core/errors.js'
import { ensureDir, writeFileAtomic } from '../../../core/fsutil.js'
import * as rand from '../../../core/rand.js'
import type { HandlerContext } from '../../../core/registry.js'
import type { File, Model3D } from '../../../core/schemas.js'
import {
  baseReq,
  DEFAULT_MODEL,
  draftContent,
  findModel,
  type ModeOptions,
  type ModelOptions,
  normalizeTask,
  parseModelOptions,
  VIEWS,
  Web,
} from './model3d.js'

type Ctx = HandlerContext

/** `model` 命令（AGENTS 4.7）：即梦网页版的图生 3D。 */

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const POLL_MS = 10_000

export async function modelOptions(ctx: Ctx): Promise<ModelOptions[]> {
  const web = new Web(ctx)
  web.requireLogin()
  return parseModelOptions(await web.catalog())
}

interface LocalImage {
  path: string
  view: string
  data: Uint8Array
}

async function readImages(ctx: Ctx): Promise<LocalImage[]> {
  const paths = (ctx.options.image as string[] | undefined) ?? []
  const views = ((ctx.options.view as string[] | undefined) ?? []).flatMap((v) => v.split(',')).map((v) => v.trim().toLowerCase()).filter(Boolean)
  if (paths.length < 1 || paths.length > 6) throw new CatbusError('USAGE', `要 1~6 张图片，现在是 ${paths.length} 张`, { hint: 'catbus jimeng model create --image front.png --image back.png' })
  if (views.length > paths.length) throw new CatbusError('USAGE', `--view 有 ${views.length} 个，比图片多`)
  const images: LocalImage[] = []
  for (const [i, p] of paths.entries()) {
    const view = views[i] ?? VIEWS.filter((v) => !views.includes(v))[i - views.length]
    if (!view || !(VIEWS as readonly string[]).includes(view)) throw new CatbusError('USAGE', `不支持的视角：${view}`, { hint: `取值：${VIEWS.join('、')}` })
    const path = resolve(p)
    if (!IMAGE_EXT.has(extname(path).toLowerCase())) throw new CatbusError('USAGE', `只支持 PNG、JPG、WebP 图片：${p}`)
    const st = await stat(path).catch(() => null)
    if (!st?.isFile()) throw new CatbusError('USAGE', `找不到图片：${p}`)
    if (st.size > MAX_IMAGE_BYTES) throw new CatbusError('USAGE', `图片超过 20MB：${p}`)
    images.push({ path, view, data: new Uint8Array(await readFile(path)) })
  }
  const dup = images.map((i) => i.view).find((v, i, a) => a.indexOf(v) !== i)
  if (dup) throw new CatbusError('USAGE', `视角 ${dup} 重复了`, { hint: '每张图用不同的 --view' })
  return images
}

function pick(name: string, value: string | undefined, o: { values: string[]; default: string | null }): string | undefined {
  if (value === undefined) return o.default ?? undefined
  if (o.values.length && !o.values.includes(value)) throw new CatbusError('USAGE', `--${name} 不支持 ${value}`, { hint: `取值：${o.values.join('、')}（catbus jimeng model options）` })
  return value
}

/** 按模型目录校验参数、补默认值（照网页版 HM() 的校验）。 */
function resolveParams(ctx: Ctx, model: ModelOptions, images: LocalImage[]) {
  const mode: ModeOptions | undefined = model.modes.i23d
  if (!mode) throw new CatbusError('UNSUPPORTED', `模型 ${model.key} 不支持图生 3D`)
  const views = images.map((i) => i.view)
  if (mode.min_images != null && images.length < mode.min_images) throw new CatbusError('USAGE', `模型 ${model.key} 至少要 ${mode.min_images} 张图`)
  if (mode.max_images != null && images.length > mode.max_images) throw new CatbusError('USAGE', `模型 ${model.key} 最多 ${mode.max_images} 张图`)
  const bad = views.find((v) => mode.views.length && !mode.views.includes(v))
  if (bad) throw new CatbusError('USAGE', `模型 ${model.key} 不支持视角 ${bad}`, { hint: `取值：${mode.views.join('、')}` })
  const missing = mode.required_views.filter((v) => !views.includes(v))
  if (missing.length) throw new CatbusError('USAGE', `缺少必需的视角：${missing.join('、')}`)
  const prompt = (ctx.options.prompt as string | undefined)?.trim() || undefined
  if (prompt && !mode.prompt.allowed) throw new CatbusError('USAGE', `模型 ${model.key} 的图生 3D 不接受 --prompt`)
  if (prompt && mode.prompt.max_chars && [...prompt].length > mode.prompt.max_chars) throw new CatbusError('USAGE', `--prompt 超过 ${mode.prompt.max_chars} 个字`)
  return {
    prompt,
    geometry: pick('geometry', ctx.options.geometry as string | undefined, mode.geometry),
    texture: pick('texture', ctx.options.texture as string | undefined, mode.texture),
    material: pick('material', ctx.options.material as string | undefined, mode.material),
    format: pick('format', ctx.options.format as string | undefined, mode.format) ?? 'glb',
  }
}

export async function modelCreate(ctx: Ctx): Promise<unknown> {
  const images = await readImages(ctx)
  const web = new Web(ctx)
  const preview = Boolean(ctx.options.preview)
  if (!preview) web.requireLogin()
  const wanted = (ctx.options.model as string | undefined) ?? DEFAULT_MODEL
  let model: ModelOptions | undefined
  if (web.loggedIn) {
    const models = parseModelOptions(await web.catalog())
    model = findModel(models, wanted)
    if (!model) throw new CatbusError('USAGE', `没有 3D 模型 ${wanted}`, { hint: `可用：${models.map((m) => m.key).join('、')}（catbus jimeng model options）` })
  } else {
    ctx.log.warn('没有即梦网页版登录态，--preview 跳过模型目录的校验和默认值')
  }
  const params = model
    ? resolveParams(ctx, model, images)
    : {
        prompt: (ctx.options.prompt as string | undefined)?.trim() || undefined,
        geometry: ctx.options.geometry as string | undefined,
        texture: ctx.options.texture as string | undefined,
        material: ctx.options.material as string | undefined,
        format: (ctx.options.format as string | undefined) ?? 'glb',
      }
  const modelKey = model?.key ?? wanted

  if (preview) {
    const req = baseReq({ model: modelKey, ...params, images: images.map((i) => ({ uri: `<上传 ${basename(i.path)}>`, view: i.view })) })
    return {
      preview: true,
      model: modelKey,
      images: images.map((i) => ({ path: i.path, view: i.view, size: i.data.length })),
      base_req: req,
      credit: web.loggedIn ? await web.credit() : null,
    }
  }

  const before = await web.credit()
  const uploaded: { uri: string; view: string }[] = []
  for (const [i, img] of images.entries()) {
    ctx.log.info(`上传 ${i + 1}/${images.length}：${basename(img.path)}（${img.view}）`)
    const r = await web.uploadImage(img.data)
    uploaded.push({ uri: r.uri, view: img.view })
  }
  const req = baseReq({ model: modelKey, ...params, images: uploaded })
  const submitId = rand.uuid4()
  ctx.log.info(`提交 3D 生成：${modelKey}，${uploaded.length} 张图，格式 ${params.format}`)
  const data = await web.generate(submitId, draftContent(req))
  const after = await web.credit()
  const cost = before != null && after != null && before > after ? before - after : null
  if (cost != null) ctx.log.info(`消耗 ${cost} 积分（${before} → ${after}）`)
  let task = normalizeTask({ submit_id: submitId, ...data }, cost)
  if (!task.id) task = { ...task, id: submitId }
  if (!ctx.options.wait) {
    ctx.log.info(`已提交，用 catbus jimeng model get ${task.id} 查看进度`)
    return task
  }
  task = await waitTask(ctx, web, task.id, cost)
  if (task.status === 'succeeded' && ctx.options.dir) await saveFiles(ctx, web, task)
  return task
}

async function waitTask(ctx: Ctx, web: Web, id: string, cost: number | null): Promise<Model3D> {
  const timeout = Number(ctx.options.timeout ?? 1800) * 1000
  const start = rand.now()
  let last = ''
  for (;;) {
    const h = await web.history(id)
    if (h) {
      const task = normalizeTask(h, cost)
      if (task.status !== last) ctx.log.info(`状态：${task.status}`)
      last = task.status
      if (task.status === 'succeeded') return task
      if (task.status === 'failed') throw new CatbusError('UPSTREAM', `3D 生成失败：${task.error}`, { detail: { id: task.id, submit_id: task.submit_id } })
    }
    if (rand.now() - start > timeout) {
      throw new CatbusError('ERROR', `等了 ${Math.round(timeout / 1000)} 秒还没生成完`, { hint: `catbus jimeng model get ${id}`, detail: { id } })
    }
    await rand.sleep(POLL_MS, ctx.signal)
  }
}

async function getTask(ctx: Ctx, web: Web): Promise<Model3D> {
  const id = String(ctx.args.task ?? '').trim()
  if (!id) throw new CatbusError('USAGE', '缺少任务 ID')
  const h = await web.history(id)
  if (!h) throw new CatbusError('UPSTREAM', `找不到 3D 任务 ${id}`, { detail: { id } })
  return normalizeTask(h)
}

export async function modelGet(ctx: Ctx): Promise<Model3D> {
  const web = new Web(ctx)
  web.requireLogin()
  return getTask(ctx, web)
}

export async function modelDownload(ctx: Ctx): Promise<File[]> {
  const web = new Web(ctx)
  web.requireLogin()
  const task = await getTask(ctx, web)
  if (task.status !== 'succeeded') throw new CatbusError('UPSTREAM', `3D 任务还没完成（${task.status}）`, { hint: `catbus jimeng model get ${task.id}` })
  return saveFiles(ctx, web, task)
}

/** 主文件 jimeng_<id>.<格式>，附属文件按相对路径放进 jimeng_<id>/。 */
async function saveFiles(ctx: Ctx, web: Web, task: Model3D): Promise<File[]> {
  if (!task.files.length) throw new CatbusError('UPSTREAM', '3D 任务没有可下载的模型文件')
  const dir = resolve((ctx.options.dir as string | undefined) ?? '.')
  const sub = join(dir, `jimeng_${task.id}`)
  const out: File[] = []
  for (const [i, f] of task.files.entries()) {
    const path = i === 0 ? join(dir, `jimeng_${task.id}.${extname(f.name).slice(1) || 'glb'}`) : join(sub, ...f.name.split('/'))
    if (i > 0 && !path.startsWith(sub + sep)) throw new CatbusError('UPSTREAM', `附属文件路径不安全：${f.name}`)
    const existing = await stat(path).catch(() => null)
    if (existing && !ctx.options.overwrite) {
      ctx.log.info(`已存在，跳过：${path}`)
      out.push({ path, type: 'model', url: f.url, size: existing.size })
      continue
    }
    ctx.log.info(`下载 ${i + 1}/${task.files.length}：${f.name}`)
    const res = await web.http.request({ url: f.url, headers: [['User-Agent', 'Mozilla/5.0']], cookies: false })
    if (!res.ok) throw new CatbusError('UPSTREAM', `下载失败：HTTP ${res.status}`, { detail: { status: res.status, name: f.name } })
    const data = new Uint8Array(await res.arrayBuffer())
    await ensureDir(dirname(path))
    await writeFileAtomic(path, data)
    out.push({ path, type: 'model', url: f.url, size: data.length })
  }
  return out
}
