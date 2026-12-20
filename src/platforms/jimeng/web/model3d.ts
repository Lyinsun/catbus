import { createHmac } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { CatbusError } from '../../../core/errors.js'
import { md5Hex, sha256Hex } from '../../../core/hash.js'
import type { HttpClient, HttpResponse } from '../../../core/http.js'
import { compactJson, jsonLoads } from '../../../core/py.js'
import * as rand from '../../../core/rand.js'
import type { HandlerContext } from '../../../core/registry.js'
import type { Model3D } from '../../../core/schemas.js'
import { withRaw } from '../../../core/schemas.js'
import * as toolkit from '../../../core/toolkit.js'

/**
 * 即梦网页版的 3D 生成（创作 → 生成 → 3D 生成）。官方 CLI dreamina 没有 3D 命令，
 * 它的 OAuth 会话调网页版的生成接口会返回 3018 permission denied，所以这里用网页登录态（scopes.web 的 cookie）。
 *
 * 接口与参数来自网页版前端（2026-12）：
 * - 模型目录：POST /mweb/v1/model3d_generate/get_common_config
 * - 上传图片：POST /mweb/v1/get_upload_token（scene=2）→ ImageX ApplyImageUpload → 上传 → CommitImageUpload
 * - 提交：POST /mweb/v1/aigc_draft/generate，draft_content 的主组件是 model3d_base_component，参数在 base_req
 * - 查询：POST /mweb/v1/get_history_by_ids，结果在 item_list[].model3d
 */

export const ORIGIN = 'https://jimeng.jianying.com'
export const AID = '513695'
const APPVR = '5.8.0'
const PF = '7'
const DA_VERSION = '3.1.3'
const WEB_VERSION = '7.5.0'
/** 前端建 3D 草稿用的协议版本（module OD 里的常量）。 */
export const DRAFT_VERSION = '3.3.41'
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
const REFERER = `${ORIGIN}/ai-tool/generate?type=model3d`
const IMAGEX_REGION = 'cn-north-1'

/** 3D 参考图的视角，`--view` 不给时按这个顺序依次对应每张图（网页版的槽位顺序）。 */
export const VIEWS = ['front', 'back', 'left', 'right', 'top', 'bottom'] as const
export const DEFAULT_MODEL = 'seed3d_3_0'

type Json = Record<string, any>

/** 网页版请求头里的 sign：md5("9e2c|<路径后 7 位>|pf|appvr|秒级时间|tdid|11ac")。 */
export function webSign(path: string, ts: number): string {
  return md5Hex(`9e2c|${path.slice(-7)}|${PF}|${APPVR}|${ts}||11ac`)
}

export class Web {
  readonly http: HttpClient

  constructor(readonly ctx: HandlerContext) {
    this.http = toolkit.httpClient(ctx, { scope: 'web' })
  }

  /** 有没有网页登录态。 */
  get loggedIn(): boolean {
    return Boolean(this.http.jar?.cookies.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss'))
  }

  requireLogin(): void {
    if (!this.loggedIn) {
      throw new CatbusError('AUTH_REQUIRED', '3D 生成需要即梦网页版的登录态', {
        hint: `catbus jimeng auth login${this.ctx.account ? ` -a ${this.ctx.account}` : ''} --method cookie --scope web --cookie @<cookie 文件>`,
      })
    }
  }

  headers(path: string): [string, string][] {
    const ts = rand.nowSeconds()
    return [
      ['Accept', 'application/json, text/plain, */*'],
      ['Content-Type', 'application/json'],
      ['appid', AID],
      ['appvr', APPVR],
      ['pf', PF],
      ['sign', webSign(path, ts)],
      ['sign-ver', '1'],
      ['device-time', String(ts)],
      ['lan', 'zh-Hans'],
      ['loc', 'cn'],
      ['Origin', ORIGIN],
      ['Referer', REFERER],
      ['User-Agent', USER_AGENT],
    ]
  }

  static commonQuery(): [string, string][] {
    return [
      ['aid', AID],
      ['device_platform', 'web'],
      ['region', 'cn'],
      ['da_version', DA_VERSION],
      ['web_version', WEB_VERSION],
    ]
  }

  async post(path: string, body: unknown, query: [string, string][] = Web.commonQuery()): Promise<Json> {
    const res = await this.http.request({ method: 'POST', url: ORIGIN + path, query, headers: this.headers(path), body: compactJson(body ?? {}) })
    return this.check(path, await parseJson(res, path))
  }

  /** 业务码：0 成功；1015 登录失效；其余报 UPSTREAM，原始码放 detail。 */
  check(path: string, r: Json): Json {
    const ret = String(r.ret ?? r.code ?? r.status_code ?? '')
    if (ret === '0' || r.message === 'success') return r
    const msg = String(r.errmsg ?? r.message ?? r.msg ?? '')
    if (ret === '1015' || /login/i.test(msg)) throw toolkit.authError(this.ctx, '即梦网页版的登录态已失效')
    if (ret === '1014') throw new CatbusError('RISK_CONTROL', `即梦接口繁忙或被风控：${msg}`, { detail: { kind: 'rate_limit', ret, path, logid: r.logid ?? null } })
    throw new CatbusError('UPSTREAM', `即梦接口出错（${path}）：${msg || ret}`, { detail: { ret, errmsg: msg, path, logid: r.logid ?? r.log_id ?? null } })
  }

  /** 网页登录态对应的用户：passport 的账号信息接口。 */
  async me(): Promise<{ id: string; name: string | null }> {
    const path = '/passport/account/info/v2/'
    const res = await this.http.request({
      method: 'GET',
      url: ORIGIN + path,
      query: [['aid', AID], ['account_sdk_source', 'web']],
      headers: [['Accept', 'application/json'], ['Referer', `${ORIGIN}/ai-tool/home`], ['User-Agent', USER_AGENT]],
    })
    const r = await parseJson(res, path)
    const d = r?.data ?? {}
    const id = d.user_id_str ?? (d.user_id != null ? String(d.user_id) : null)
    if (r?.message !== 'success' || !id) throw toolkit.authError(this.ctx, '即梦网页版的登录态无效或已过期')
    return { id: String(id), name: d.screen_name || d.name || null }
  }

  /** 积分余额（各类积分之和）。取不到时为 null，不影响生成。 */
  async credit(): Promise<number | null> {
    try {
      const path = '/commerce/v1/benefits/user_credit'
      const res = await this.http.request({ method: 'POST', url: ORIGIN + path, query: [['aid', AID]], headers: this.headers(path), body: '{}' })
      const r = await parseJson(res, path)
      return sumCredit(r?.data?.credit ?? r?.data)
    } catch (err) {
      this.ctx.log.debug(`查询积分失败：${(err as Error).message}`)
      return null
    }
  }

  // ------------------------------------------------------------ 模型目录

  async catalog(): Promise<Json> {
    const r = await this.post('/mweb/v1/model3d_generate/get_common_config', {})
    if (!Array.isArray(r.data?.model_list)) throw new CatbusError('UPSTREAM', '即梦的 3D 模型目录格式不对', { detail: { path: '/mweb/v1/model3d_generate/get_common_config' } })
    return r.data
  }

  // ------------------------------------------------------------ 上传

  async uploadImage(data: Uint8Array): Promise<{ uri: string; width: number | null; height: number | null }> {
    const token = (await this.post('/mweb/v1/get_upload_token', { scene: 2 })).data ?? {}
    for (const k of ['access_key_id', 'secret_access_key', 'session_token', 'space_name']) {
      if (!token[k]) throw new CatbusError('UPSTREAM', `get_upload_token 缺少 ${k}`)
    }
    const host = `https://${token.upload_domain || 'imagex.bytedanceapi.com'}`
    const creds = { accessKeyId: token.access_key_id, secretAccessKey: token.secret_access_key, sessionToken: token.session_token }
    const applyQuery: [string, string][] = [
      ['Action', 'ApplyImageUpload'],
      ['Version', '2018-08-01'],
      ['ServiceId', token.space_name],
      ['FileSize', String(data.length)],
      ['s', rand.string(11, 'abcdefghijklmnopqrstuvwxyz0123456789')],
    ]
    const applied = await this.imagex('GET', host, applyQuery, creds)
    const addr = applied?.Result?.UploadAddress ?? {}
    const store = addr.StoreInfos?.[0]
    const uploadHost = addr.UploadHosts?.[0]
    if (!store?.StoreUri || !store?.Auth || !uploadHost || !addr.SessionKey) throw new CatbusError('UPSTREAM', 'ApplyImageUpload 没有返回上传地址', { detail: { response: applied?.ResponseMetadata ?? null } })
    const up = await this.http.request({
      method: 'POST',
      url: `https://${uploadHost}/upload/v1/${store.StoreUri}`,
      headers: [
        ['Authorization', store.Auth],
        ['Content-CRC32', crc32(data).toString(16).padStart(8, '0')],
        ['Content-Type', 'application/octet-stream'],
        ['Content-Disposition', 'attachment; filename="undefined"'],
        ['User-Agent', USER_AGENT],
      ],
      body: data,
      cookies: false,
    })
    const upBody = await parseJson(up, '/upload/v1')
    if (upBody?.code !== 2000) throw new CatbusError('UPSTREAM', `图片上传失败：${upBody?.message ?? up.status}`, { detail: { code: upBody?.code ?? null } })
    const commitQuery: [string, string][] = [
      ['Action', 'CommitImageUpload'],
      ['Version', '2018-08-01'],
      ['ServiceId', token.space_name],
    ]
    const committed = await this.imagex('POST', host, commitQuery, creds, compactJson({ SessionKey: addr.SessionKey }))
    const result = committed?.Result ?? {}
    const plugin = result.PluginResult?.[0] ?? {}
    const uri = String(plugin.ImageUri ?? result.Results?.[0]?.Uri ?? '')
    if (!uri) throw new CatbusError('UPSTREAM', 'CommitImageUpload 没有返回图片 URI')
    const n = (v: unknown) => (Number(v) > 0 ? Number(v) : null)
    return { uri, width: n(plugin.ImageWidth), height: n(plugin.ImageHeight) }
  }

  private async imagex(method: 'GET' | 'POST', host: string, query: [string, string][], creds: AwsCreds, body?: string): Promise<Json> {
    const aws = signAwsV4({ method, query, body: body ?? '', ...creds })
    const headers: [string, string][] = [
      ['Authorization', aws.authorization],
      ['X-Amz-Date', aws['x-amz-date']],
      ['x-amz-security-token', aws['x-amz-security-token']],
      ['User-Agent', USER_AGENT],
    ]
    if (body) headers.push(['x-amz-content-sha256', aws['x-amz-content-sha256']!], ['Content-Type', 'application/json'])
    const res = await this.http.request({ method, url: `${host}/`, query, headers, body, cookies: false })
    const r = await parseJson(res, query[0]![1])
    const err = r?.ResponseMetadata?.Error
    if (err) throw new CatbusError('UPSTREAM', `ImageX ${query[0]![1]} 失败：${err.Message ?? err.Code}`, { detail: { code: err.Code ?? null } })
    return r
  }

  // ------------------------------------------------------------ 提交与查询

  async generate(submitId: string, draftContent: string, workspaceId?: string): Promise<Json> {
    const query: [string, string][] = [
      ...Web.commonQuery(),
      ['babi_param', babiParam()],
      ['generate_id', submitId],
      ['commerce_with_input_video', '1'],
    ]
    // 字段照网页版 generateByDraft：action=Init(1)，extend 里是工作区（不给时由服务端分配）
    const body = {
      action: 1,
      submit_id: submitId,
      draft_content: draftContent,
      extend: workspaceId ? { workspace_id: workspaceId } : {},
      metrics_extra: compactJson({ isToolUse: 0 }),
      http_common_info: { aid: Number(AID) },
    }
    const r = await this.post('/mweb/v1/aigc_draft/generate', body, query)
    const failCode = Number(r.data?.fail_code ?? 0)
    if (failCode) {
      throw new CatbusError('UPSTREAM', `即梦拒绝了这次 3D 生成：${r.data?.fail_starling_message || failCode}`, { detail: { fail_code: failCode, logid: r.logid ?? null } })
    }
    return r.data?.aigc_data ?? r.data ?? {}
  }

  /** 按 submit_id 或生成记录 ID 查询；找不到时为 null。 */
  async history(task: string): Promise<Json | null> {
    const byHistory = /^\d+$/.test(task)
    const body = byHistory ? { history_ids: [task] } : { submit_ids: [task], need_batch: true }
    const r = await this.post('/mweb/v1/get_history_by_ids', body)
    const data = r.data ?? {}
    return data[task] ?? (Object.values(data)[0] as Json | undefined) ?? null
  }
}

async function parseJson(res: HttpResponse, path: string): Promise<Json> {
  const text = await res.text()
  try {
    return jsonLoads(text)
  } catch {
    throw new CatbusError('UPSTREAM', `即梦接口返回的不是 JSON（${path}，HTTP ${res.status}）`, { detail: { status: res.status, path } })
  }
}

function sumCredit(c: unknown): number | null {
  if (!c || typeof c !== 'object') return null
  let total = 0
  let found = false
  for (const [k, v] of Object.entries(c as Json)) {
    if (/credit$/.test(k) && typeof v === 'number') {
      total += v
      found = true
    }
  }
  return found ? total : null
}

function babiParam(): string {
  return compactJson({
    scenario: 'workbench',
    feature_key: 'generate_model3d',
    feature_entrance: 'to_model3d',
    feature_entrance_detail: 'workbench-generate',
    tool_id: 'tool_model3d',
  })
}

// ================================================================ ImageX 的 AWS V4 签名

interface AwsCreds {
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
}

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

export function signAwsV4(o: AwsCreds & { method: string; query: [string, string][]; body: string; amzDate?: string }): Record<string, string> {
  const date = o.amzDate ?? new Date(rand.now()).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const day = date.slice(0, 8)
  const payloadHash = sha256Hex(o.body)
  const withBody = o.body.length > 0
  const signed = [...(withBody ? ['x-amz-content-sha256'] : []), 'x-amz-date', 'x-amz-security-token']
  const canonicalHeaders = (withBody ? `x-amz-content-sha256:${payloadHash}\n` : '') + `x-amz-date:${date}\nx-amz-security-token:${o.sessionToken}\n`
  const query = [...o.query].map(([k, v]) => [enc(k), enc(v)]).sort(([a, x], [b, y]) => (a! < b! ? -1 : a! > b! ? 1 : x! < y! ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('&')
  const canonical = [o.method, '/', query, canonicalHeaders, signed.join(';'), payloadHash].join('\n')
  const scope = `${day}/${IMAGEX_REGION}/imagex/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256Hex(canonical)].join('\n')
  const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()
  const key = hmac(hmac(hmac(hmac('AWS4' + o.secretAccessKey, day), IMAGEX_REGION), 'imagex'), 'aws4_request')
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  const headers: Record<string, string> = {
    authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`,
    'x-amz-date': date,
    'x-amz-security-token': o.sessionToken,
  }
  if (withBody) headers['x-amz-content-sha256'] = payloadHash
  return headers
}

// ================================================================ 模型目录与参数

export interface ModeOptions {
  views: string[]
  required_views: string[]
  min_images: number | null
  max_images: number | null
  geometry: { values: string[]; default: string | null }
  texture: { values: string[]; default: string | null }
  material: { values: string[]; default: string | null }
  format: { values: string[]; default: string | null }
  prompt: { allowed: boolean; max_chars: number | null }
}

export interface ModelOptions {
  key: string
  name: string | null
  default: boolean
  modes: Record<string, ModeOptions>
}

const valuesOf = (o: Json | undefined) => (Array.isArray(o?.values) ? o!.values.map(String) : [])
const defaultOf = (o: Json | undefined) => (o?.panel_default || o?.default_value || null) as string | null

/** 把 get_common_config 的 model_list 整理成每个模型、每种模式的取值（照网页版的 w0 / HM）。 */
export function parseModelOptions(catalog: Json): ModelOptions[] {
  const out: ModelOptions[] = []
  for (const m of catalog.model_list ?? []) {
    const modes: Record<string, ModeOptions> = {}
    for (const mode of m.options?.support_mode_list ?? []) {
      const g = m.options?.[mode]
      if (!g || !['i23d', 't23d', 'retexture'].includes(mode)) continue
      const forbidden: string[] = g.forbidden_param_list ?? []
      modes[mode] = {
        views: (g.images?.supported_views ?? []).map(String),
        required_views: (g.images?.required_views ?? []).map(String),
        min_images: g.images?.min_images ?? null,
        max_images: g.images?.max_images ?? null,
        geometry: { values: valuesOf(g.geometry_quality), default: defaultOf(g.geometry_quality) },
        // 照网页版：PBR 材质下没有面板默认值时取 default_when_textured
        texture: {
          values: valuesOf(g.texture_quality),
          default: g.texture_quality?.panel_default || (defaultOf(g.material) === 'pbr' ? g.texture_quality?.default_when_textured : null) || g.texture_quality?.default_value || null,
        },
        material: { values: valuesOf(g.material), default: defaultOf(g.material) },
        format: { values: valuesOf(g.output_format), default: defaultOf(g.output_format) },
        prompt: { allowed: Boolean(g.prompt) && !forbidden.includes('prompt'), max_chars: g.prompt?.max_prompt_chars ?? null },
      }
    }
    if (Object.keys(modes).length) out.push({ key: String(m.model_req_key), name: m.model_name || m.model_name_starling_key || null, default: m.model_req_key === catalog.default_model_req_key, modes })
  }
  return out
}

/** 模型 key 的宽松匹配：去掉 dreamina_ 前缀、统一成小写下划线（照网页版）。 */
export function normalizeModelKey(key: string): string {
  const k = key.trim().toLowerCase()
  return (k.startsWith('dreamina_') ? k.slice(9) : k).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

export function findModel(models: ModelOptions[], key: string): ModelOptions | undefined {
  const want = normalizeModelKey(key)
  return models.find((m) => m.key === key) ?? models.find((m) => normalizeModelKey(m.key) === want)
}

export interface BaseReqInput {
  model: string
  images: { uri: string; view: string }[]
  prompt?: string
  geometry?: string
  texture?: string
  material?: string
  format?: string
}

/** 图生 3D（i23d）的 base_req：字段与顺序照网页版 HM()。 */
export function baseReq(o: BaseReqInput): Json {
  const req: Json = { model: o.model, mode: 'i23d' }
  if (o.material) req.material = o.material
  req.output_format = o.format || 'glb'
  if (o.geometry) req.geometry_quality = o.geometry
  if (o.texture) req.texture_quality = o.texture
  const prompt = o.prompt?.trim()
  if (prompt) req.prompt = prompt
  req.images = o.images.map((i) => ({ image_uri: i.uri, view: i.view }))
  return req
}

/** 3D 草稿：一个 model3d_base_component 主组件，base_req 挂在组件上（照网页版 OD.kn）。 */
export function draftContent(req: Json): string {
  const componentId = rand.uuid4()
  return compactJson({
    type: 'draft',
    id: rand.uuid4(),
    min_version: DRAFT_VERSION,
    min_features: [],
    is_from_tsn: true,
    version: DRAFT_VERSION,
    main_component_id: componentId,
    component_list: [
      {
        type: 'model3d_base_component',
        id: componentId,
        min_version: DRAFT_VERSION,
        aigc_mode: 'workbench',
        metadata: {
          type: '',
          id: rand.uuid4(),
          created_platform: 3,
          created_platform_version: '',
          created_time_in_ms: String(rand.now()),
          created_did: '',
        },
        base_req: req,
      },
    ],
  })
}

// ================================================================ 归一化

const time = (sec: unknown) => (Number(sec) > 0 ? new Date(Number(sec) * 1000).toISOString() : null)

/** 生成记录 → Model3D。 */
export function normalizeTask(h: Json, cost: number | null = null): Model3D {
  const item = (h.item_list ?? []).find((i: Json) => i?.model3d) ?? h.item_list?.[0] ?? {}
  const m = item.model3d ?? {}
  let req: Json = {}
  try {
    const draft = typeof h.draft_content === 'string' ? jsonLoads(h.draft_content) : null
    const comp = draft?.component_list?.find((c: Json) => c.id === draft.main_component_id) ?? draft?.component_list?.[0]
    req = comp?.base_req ?? {}
  } catch {}
  const fileUrl: string | null = m.file_url ?? m.fileUrl ?? null
  const format = String(m.format || req.output_format || '').toLowerCase() || null
  const files: { name: string; url: string }[] = []
  if (fileUrl) files.push({ name: `model.${format && format !== 'zip' ? format : extOf(fileUrl) ?? 'glb'}`, url: fileUrl })
  for (const a of m.extra_info?.obj_assets ?? m.extraInfo?.objAssets ?? []) {
    const url = a.download_url ?? a.downloadUrl ?? a.url
    if (a.path && url) files.push({ name: String(a.path), url: String(url) })
  }
  const failCode = Number(h.task?.fail_code ?? h.fail_code ?? 0)
  // GenerateTaskStatus：10 / 40 审核没通过，30 生成失败，45 / 50 成功
  const status = Number(h.status)
  const failed = !fileUrl && ([10, 30, 40].includes(status) || failCode > 0)
  const queued = !fileUrl && !failed && Number(h.queue_info?.queue_idx ?? 0) > 0
  const cover = item.common_attr?.cover_url ?? m.cover_url ?? m.coverUrl ?? null
  return withRaw(
    {
      id: String(h.history_record_id ?? h.task?.history_id ?? ''),
      submit_id: h.submit_id ?? h.task?.submit_id ?? null,
      url: null,
      status: fileUrl ? 'succeeded' : failed ? 'failed' : queued ? 'queued' : 'generating',
      model: h.model_info?.model_req_key ?? req.model ?? null,
      mode: req.mode ?? null,
      format,
      prompt: req.prompt ?? null,
      images: (req.images ?? []).map((i: Json) => ({ uri: String(i.image_uri), view: String(i.view) })),
      cost: cost ?? (Number.isFinite(Number(h.forecast_generate_cost)) && h.forecast_generate_cost != null ? Number(h.forecast_generate_cost) : null),
      created_at: time(h.created_time),
      finished_at: time(h.finish_time ?? h.task?.finish_time),
      cover,
      files,
      error: failed ? String(h.fail_starling_message || h.task?.fail_msg || `fail_code ${failCode || status}`) : null,
    } satisfies Model3D,
    h,
  )
}

function extOf(url: string): string | null {
  try {
    const m = /\.([a-z0-9]{2,5})$/i.exec(new URL(url).pathname)
    return m ? m[1]!.toLowerCase() : null
  } catch {
    return null
  }
}
