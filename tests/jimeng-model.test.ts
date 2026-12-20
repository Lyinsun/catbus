import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeResponse, type HttpResponse, mockSender, type PreparedRequest } from '../src/core/http.js'
import * as rand from '../src/core/rand.js'
import { sys } from '../src/platforms/jimeng/web/dreamina.js'
import { baseReq, draftContent, normalizeTask, parseModelOptions, signAwsV4, webSign } from '../src/platforms/jimeng/web/model3d.js'
import { cli, useTempHome } from './helpers.js'

// 即梦网页版的 3D 生成（AGENTS 4.7）：假 cookie、合成响应，校验请求和输出。

const home = useTempHome()
const NOW = new Date('2026-12-20T12:00:00+08:00').getTime()
const COOKIE = 'sessionid=fake-session; sid_tt=fake-session; uid_tt=fake-uid'
const json = (body: object) => fakeResponse(body, { headers: [['content-type', 'application/json']] })

const CATALOG = {
  default_model_req_key: 'dreamina_seed3d_3_0',
  model_list: [
    {
      model_req_key: 'dreamina_seed3d_3_0',
      model_name: 'Seed 3D 3.0',
      options: {
        support_mode_list: ['i23d', 't23d'],
        i23d: {
          images: { supported_views: ['front', 'back', 'left', 'right', 'top', 'bottom'], required_views: ['front'], min_images: 1, max_images: 6 },
          geometry_quality: { values: ['standard', 'high'], default_value: 'standard' },
          texture_quality: { values: ['standard', 'detailed'], panel_default: 'detailed' },
          material: { values: ['pbr'], default_value: 'pbr' },
          output_format: { values: ['glb', 'obj', 'fbx'], default_value: 'glb' },
          forbidden_param_list: ['prompt'],
        },
        t23d: { prompt: { max_prompt_chars: 500 } },
      },
    },
    { model_req_key: 'tripo_v3_1', options: { support_mode_list: ['t23d'], t23d: {} } },
  ],
}

interface Call {
  method: string
  url: URL
  headers: [string, string][]
  cookies: [string, string][]
  body: string
}

let calls: Call[]
let credit: number
let history: Record<string, unknown>
let restore: (() => void) | undefined
let restoreClock: () => void

function route(p: PreparedRequest): HttpResponse {
  const u = new URL(p.url)
  const body = p.body == null ? '' : typeof p.body === 'string' ? p.body : Buffer.from(p.body).toString('utf8')
  calls.push({ method: p.method, url: u, headers: p.headers, cookies: p.cookies, body })
  const action = u.searchParams.get('Action')
  if (u.host === 'imagex.bytedanceapi.com' && action === 'ApplyImageUpload') {
    return json({ Result: { UploadAddress: { StoreInfos: [{ StoreUri: `tos-cn-i-test/img${calls.length}`, Auth: 'store-auth' }], UploadHosts: ['tos.example.com'], SessionKey: `sk${calls.length}` } } })
  }
  if (u.host === 'imagex.bytedanceapi.com' && action === 'CommitImageUpload') {
    const sk = JSON.parse(body).SessionKey
    return json({ Result: { Results: [{ Uri: `tos-cn-i-test/${sk}` }], PluginResult: [{ ImageUri: `tos-cn-i-test/${sk}`, ImageWidth: 800, ImageHeight: 1200 }] } })
  }
  if (u.host === 'tos.example.com') return json({ code: 2000, message: 'Success' })
  if (u.host === 'cdn.example.com') return fakeResponse(new TextEncoder().encode(`file:${u.pathname}`))
  switch (u.pathname) {
    case '/passport/account/info/v2/':
      return json({ message: 'success', data: { user_id_str: '1001', screen_name: '即梦用户' } })
    case '/commerce/v1/benefits/user_credit':
      return json({ ret: '0', data: { credit: { gift_credit: 0, purchase_credit: 0, vip_credit: credit } } })
    case '/mweb/v1/model3d_generate/get_common_config':
      return json({ ret: '0', data: CATALOG })
    case '/mweb/v1/get_upload_token':
      return json({ ret: '0', data: { access_key_id: 'AKTEST', secret_access_key: 'secret', session_token: 'sts-token', space_name: 'tb4s082cfz', upload_domain: 'imagex.bytedanceapi.com' } })
    case '/mweb/v1/aigc_draft/generate': {
      credit -= 90
      const submit = JSON.parse(body).submit_id
      return json({ ret: '0', data: { fail_code: 0, aigc_data: { history_record_id: '77001', submit_id: submit, status: 20, draft_content: JSON.parse(body).draft_content, item_list: [] } } })
    }
    case '/mweb/v1/get_history_by_ids':
      return json({ ret: '0', data: history })
  }
  throw new Error(`未模拟的请求：${p.method} ${p.url}`)
}

async function loginWeb(account = 'a') {
  const r = await cli('jimeng', 'auth', 'login', '-a', account, '--method', 'cookie', '--scope', 'web', '--cookie', COOKIE)
  expect(r.code, r.stderr).toBe(0)
  return r
}

const doneHistory = (id = '77001') => ({
  [id]: {
    history_record_id: id,
    submit_id: 'sub-1',
    status: 50,
    created_time: 1797750000,
    finish_time: 1797750300,
    model_info: { model_req_key: 'dreamina_seed3d_3_0' },
    draft_content: draftContent(baseReq({ model: 'dreamina_seed3d_3_0', images: [{ uri: 'tos/a', view: 'front' }], format: 'obj' })),
    item_list: [
      {
        common_attr: { cover_url: 'https://cdn.example.com/cover.webp' },
        model3d: {
          file_url: 'https://cdn.example.com/model.obj?x-sign=1',
          format: 'obj',
          extra_info: { obj_assets: [{ path: 'textures/albedo.png', download_url: 'https://cdn.example.com/albedo.png' }, { path: 'model.mtl', download_url: 'https://cdn.example.com/model.mtl' }] },
        },
      },
    ],
  },
})

beforeEach(() => {
  calls = []
  credit = 6160
  history = {}
  restoreClock = rand.deterministic({ now: NOW })
  restore = mockSender(route)
  // 只导入网页登录态的账号不会碰 dreamina；碰了就是 bug
  vi.spyOn(sys, 'dreamina').mockImplementation(async (args) => {
    throw new Error(`不应调用 dreamina ${args.join(' ')}`)
  })
  vi.spyOn(sys, 'readKeyring').mockImplementation(async () => null)
  vi.spyOn(sys, 'writeKeyring').mockImplementation(async () => {})
})

afterEach(() => {
  restore?.()
  restoreClock()
})

const images = () => {
  const dir = join(home.dir, 'in')
  mkdirSync(dir, { recursive: true })
  for (const n of ['front.png', 'right.png', 'back.png']) writeFileSync(join(dir, n), `png:${n}`)
  return ['--image', join(dir, 'front.png'), '--image', join(dir, 'right.png'), '--image', join(dir, 'back.png')]
}

describe('jimeng model：签名与请求体', () => {
  it('网页版 sign 是 md5(9e2c|路径后 7 位|pf|appvr|时间||11ac)', () => {
    // 独立算一遍：路径 /mweb/v1/aigc_draft/generate 的后 7 位是 enerate
    const { createHash } = require('node:crypto') as typeof import('node:crypto')
    const want = createHash('md5').update('9e2c|enerate|7|5.8.0|1797750000||11ac').digest('hex')
    expect(webSign('/mweb/v1/aigc_draft/generate', 1797750000)).toBe(want)
  })

  it('ImageX 的 AWS V4：带 body 时签 x-amz-content-sha256，query 按键排序', () => {
    const h = signAwsV4({ method: 'POST', query: [['Version', '2018-08-01'], ['Action', 'CommitImageUpload']], body: '{"SessionKey":"s"}', accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'TOKEN', amzDate: '20261220T040000Z' })
    expect(h.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/20261220\/cn-north-1\/imagex\/aws4_request, SignedHeaders=x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/)
    expect(h['x-amz-content-sha256']).toHaveLength(64)
    const get = signAwsV4({ method: 'GET', query: [['Action', 'ApplyImageUpload']], body: '', accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'TOKEN', amzDate: '20261220T040000Z' })
    expect(get.authorization).toContain('SignedHeaders=x-amz-date;x-amz-security-token,')
    expect(get['x-amz-content-sha256']).toBeUndefined()
  })

  it('base_req 的字段与顺序照网页版；草稿的主组件是 model3d_base_component', () => {
    const req = baseReq({ model: 'm', images: [{ uri: 'u1', view: 'front' }], geometry: 'high', texture: 'detailed', material: 'pbr', format: 'glb', prompt: '  ' })
    expect(Object.keys(req)).toEqual(['model', 'mode', 'material', 'output_format', 'geometry_quality', 'texture_quality', 'images'])
    expect(req.images).toEqual([{ image_uri: 'u1', view: 'front' }])
    const draft = JSON.parse(draftContent(req))
    expect(draft).toMatchObject({ type: 'draft', version: '3.3.41', min_version: '3.3.41' })
    expect(draft.component_list).toHaveLength(1)
    expect(draft.component_list[0]).toMatchObject({ type: 'model3d_base_component', id: draft.main_component_id, aigc_mode: 'workbench', base_req: req })
  })

  it('模型目录：只留有可用模式的模型，取默认值', () => {
    const models = parseModelOptions(CATALOG)
    expect(models.map((m) => m.key)).toEqual(['dreamina_seed3d_3_0', 'tripo_v3_1'])
    expect(models[0]).toMatchObject({ default: true, name: 'Seed 3D 3.0' })
    expect(models[0]!.modes.i23d).toMatchObject({ required_views: ['front'], max_images: 6, texture: { default: 'detailed' }, format: { values: ['glb', 'obj', 'fbx'] }, prompt: { allowed: false } })
  })

  it('PBR 材质下贴图质量没有面板默认值时取 default_when_textured（照网页版）', () => {
    const cat = { model_list: [{ model_req_key: 'm', options: { support_mode_list: ['i23d'], i23d: { material: { values: ['shaded', 'pbr'], default_value: 'pbr' }, texture_quality: { values: ['standard', 'detailed'], default_when_textured: 'standard' } } } }] }
    expect(parseModelOptions(cat)[0]!.modes.i23d!.texture.default).toBe('standard')
  })

  it('生成记录归一化：主文件 + OBJ 附属文件，状态 succeeded', () => {
    const t = normalizeTask(doneHistory()['77001'] as never)
    expect(t).toMatchObject({ id: '77001', submit_id: 'sub-1', status: 'succeeded', model: 'dreamina_seed3d_3_0', mode: 'i23d', format: 'obj', cost: null, error: null })
    expect(t.files.map((f) => f.name)).toEqual(['model.obj', 'textures/albedo.png', 'model.mtl'])
    expect(t.created_at).toBe('2026-12-20T07:00:00.000Z')
    expect(normalizeTask({ history_record_id: '1', status: 30, fail_starling_message: '生成失败' }).status).toBe('failed')
    expect(normalizeTask({ history_record_id: '1', status: 20, queue_info: { queue_idx: 3 } }).status).toBe('queued')
    expect(normalizeTask({ history_record_id: '1', status: 20 }).status).toBe('generating')
  })
})

describe('jimeng model：命令', () => {
  it('auth login --method cookie --scope web：校验后写进 scopes.web', async () => {
    const r = await loginWeb()
    expect(r.env.data).toMatchObject({ account: 'a', current: true, user: { id: '1001', name: '即梦用户' } })
    const saved = JSON.parse(readFileSync(join(home.dir, 'auth/jimeng/web/a.json'), 'utf8'))
    expect(saved.scopes.web.cookies.map((c: { name: string }) => c.name)).toEqual(['sessionid', 'sid_tt', 'uid_tt'])
    expect(calls.map((c) => c.url.pathname)).toEqual(['/passport/account/info/v2/'])
    expect(calls[0]!.cookies).toContainEqual(['sessionid', 'fake-session'])
  })

  it('cookie 里没有 sessionid：USAGE，不发请求', async () => {
    const r = await cli('jimeng', 'auth', 'login', '-a', 'a', '--method', 'cookie', '--cookie', 'foo=bar')
    expect(r.env.error.code).toBe('USAGE')
    expect(calls).toHaveLength(0)
  })

  it('没有网页登录态时 model create 报 AUTH_REQUIRED，提示导入 cookie', async () => {
    const r = await cli('jimeng', 'model', 'create', ...images(), '-a', 'nobody')
    expect(r.code).toBe(3)
    expect(r.env.error.code).toBe('AUTH_REQUIRED')
  })

  it('--preview：查目录补默认值，打印 base_req，不上传、不提交', async () => {
    await loginWeb()
    calls = []
    const r = await cli('jimeng', 'model', 'create', ...images(), '--view', 'front,right,back', '--preview')
    expect(r.code, r.stderr).toBe(0)
    expect(r.env.data).toMatchObject({ preview: true, model: 'dreamina_seed3d_3_0', credit: 6160 })
    expect(r.env.data.base_req).toEqual({
      model: 'dreamina_seed3d_3_0',
      mode: 'i23d',
      material: 'pbr',
      output_format: 'glb',
      geometry_quality: 'standard',
      texture_quality: 'detailed',
      images: [
        { image_uri: '<上传 front.png>', view: 'front' },
        { image_uri: '<上传 right.png>', view: 'right' },
        { image_uri: '<上传 back.png>', view: 'back' },
      ],
    })
    expect(calls.map((c) => c.url.pathname)).toEqual(['/mweb/v1/model3d_generate/get_common_config', '/commerce/v1/benefits/user_credit'])
  })

  it('参数按目录校验：取值不对、缺 front、不接受 prompt', async () => {
    await loginWeb()
    const bad = await cli('jimeng', 'model', 'create', ...images(), '--geometry', 'ultra', '--preview')
    expect(bad.env.error).toMatchObject({ code: 'USAGE', message: '--geometry 不支持 ultra' })
    const dir = join(home.dir, 'in')
    const noFront = await cli('jimeng', 'model', 'create', '--image', join(dir, 'back.png'), '--view', 'back', '--preview')
    expect(noFront.env.error.message).toContain('front')
    const prompt = await cli('jimeng', 'model', 'create', ...images(), '--prompt', '一个法师', '--preview')
    expect(prompt.env.error.message).toContain('不接受 --prompt')
    const many = await cli('jimeng', 'model', 'create', ...Array(7).fill(['--image', join(dir, 'front.png')]).flat(), '--preview')
    expect(many.env.error.message).toContain('1~6')
    const dup = await cli('jimeng', 'model', 'create', ...images(), '--view', 'front,front', '--preview')
    expect(dup.env.error.message).toContain('重复')
  })

  it('model create：上传 → 提交草稿，积分取前后差', async () => {
    await loginWeb()
    calls = []
    const r = await cli('jimeng', 'model', 'create', ...images(), '--view', 'front,right,back', '--format', 'obj')
    expect(r.code, r.stderr).toBe(0)
    expect(r.env.data).toMatchObject({ id: '77001', status: 'generating', model: 'dreamina_seed3d_3_0', mode: 'i23d', format: 'obj', cost: 90 })
    expect(r.env.data.images.map((i: { view: string }) => i.view)).toEqual(['front', 'right', 'back'])
    // 每张图：get_upload_token → Apply → 上传 → Commit
    const paths = calls.map((c) => `${c.url.host}${c.url.pathname}${c.url.searchParams.get('Action') ? '?' + c.url.searchParams.get('Action') : ''}`)
    expect(paths.filter((p) => p.endsWith('/get_upload_token'))).toHaveLength(3)
    expect(paths.filter((p) => p.endsWith('ApplyImageUpload'))).toHaveLength(3)
    const upload = calls.find((c) => c.url.host === 'tos.example.com')!
    expect(upload.headers).toContainEqual(['Authorization', 'store-auth'])
    expect(upload.cookies).toEqual([])
    const gen = calls.find((c) => c.url.pathname === '/mweb/v1/aigc_draft/generate')!
    expect(gen.headers.map(([k]) => k)).toEqual(['Accept', 'Content-Type', 'appid', 'appvr', 'pf', 'sign', 'sign-ver', 'device-time', 'lan', 'loc', 'Origin', 'Referer', 'User-Agent'])
    expect(gen.headers).toContainEqual(['sign', webSign('/mweb/v1/aigc_draft/generate', Math.floor(NOW / 1000))])
    expect(gen.url.searchParams.get('aid')).toBe('513695')
    expect(JSON.parse(gen.url.searchParams.get('babi_param')!)).toMatchObject({ feature_key: 'generate_model3d', tool_id: 'tool_model3d' })
    const body = JSON.parse(gen.body)
    expect(Object.keys(body)).toEqual(['action', 'submit_id', 'draft_content', 'extend', 'metrics_extra', 'http_common_info'])
    expect(body).toMatchObject({ action: 1, http_common_info: { aid: 513695 }, metrics_extra: '{"isToolUse":0}' })
    const req = JSON.parse(body.draft_content).component_list[0].base_req
    expect(req).toMatchObject({ model: 'dreamina_seed3d_3_0', mode: 'i23d', output_format: 'obj' })
    const uris = req.images.map((i: { image_uri: string }) => i.image_uri)
    expect(uris).toHaveLength(3)
    expect(new Set(uris).size).toBe(3)
    for (const u of uris) expect(u).toMatch(/^tos-cn-i-test\/sk\d+$/)
    expect(r.stderr).toContain('消耗 90 积分')
  })

  it('model get / download：按记录 ID 查询，主文件 + 附属文件落盘', async () => {
    await loginWeb()
    history = doneHistory()
    const g = await cli('jimeng', 'model', 'get', '77001')
    expect(g.env.data).toMatchObject({ id: '77001', status: 'succeeded', files: [{ name: 'model.obj' }, { name: 'textures/albedo.png' }, { name: 'model.mtl' }] })
    const q = calls.filter((c) => c.url.pathname === '/mweb/v1/get_history_by_ids').at(-1)!
    expect(JSON.parse(q.body)).toEqual({ history_ids: ['77001'] })
    const out = join(home.dir, 'out')
    const d = await cli('jimeng', 'model', 'download', '77001', '--dir', out)
    expect(d.code, d.stderr).toBe(0)
    expect(d.env.data.map((f: { path: string; type: string }) => [f.path.slice(out.length + 1), f.type])).toEqual([
      ['jimeng_77001.obj', 'model'],
      [join('jimeng_77001', 'textures', 'albedo.png'), 'model'],
      [join('jimeng_77001', 'model.mtl'), 'model'],
    ])
    expect(readFileSync(join(out, 'jimeng_77001.obj'), 'utf8')).toBe('file:/model.obj')
    expect(existsSync(join(out, 'jimeng_77001', 'textures', 'albedo.png'))).toBe(true)
    // CDN 下载不带即梦的 cookie
    expect(calls.filter((c) => c.url.host === 'cdn.example.com').every((c) => c.cookies.length === 0)).toBe(true)
  })

  it('还没生成完时 model download 报错，提示 model get', async () => {
    await loginWeb()
    history = { 'sub-2': { history_record_id: '77002', submit_id: 'sub-2', status: 20, item_list: [] } }
    const r = await cli('jimeng', 'model', 'download', 'sub-2')
    expect(r.env.error).toMatchObject({ code: 'UPSTREAM', hint: 'catbus jimeng model get 77002' })
    const q = calls.filter((c) => c.url.pathname === '/mweb/v1/get_history_by_ids').at(-1)!
    expect(JSON.parse(q.body)).toEqual({ submit_ids: ['sub-2'], need_batch: true })
  })

  it('登录失效（1015）：AUTH_EXPIRED', async () => {
    await loginWeb()
    restore!()
    restore = mockSender((p) => (new URL(p.url).pathname === '/mweb/v1/get_history_by_ids' ? json({ ret: '1015', errmsg: 'login error' }) : route(p)))
    const r = await cli('jimeng', 'model', 'get', '77001')
    expect(r.env.error.code).toBe('AUTH_EXPIRED')
  })

  it('只有网页登录态的账号 auth use 不动钥匙串，auth status 校验网页登录态', async () => {
    await loginWeb()
    const u = await cli('jimeng', 'auth', 'use', 'a')
    expect(u.code, u.stderr).toBe(0)
    expect(u.stderr).toContain('只有即梦网页版的登录态')
    expect(sys.writeKeyring).not.toHaveBeenCalled()
    const s = await cli('jimeng', 'auth', 'status')
    expect(s.env.data).toMatchObject({ logged_in: true, user: { id: '1001' } })
  })
})
