import { canvas } from '../src/platforms/jimeng/web/kling.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { findPlatform } from '../src/platforms/index.js'
import { keyringUser, sys } from '../src/platforms/jimeng/web/dreamina.js'
import { currentAccount, useAccount } from '../src/tui/login.js'
import { bufferLogger, LogBuffer } from '../src/tui/logs.js'
import { cli, useTempHome } from './helpers.js'
import { KEYS, start } from './tui-harness.js'

// dreamina 登录态测试（AGENTS 5.6）。这里用内存里的「钥匙串」和假的 dreamina 代替真实环境。

/** dreamina 存进钥匙串的值：go-keyring-base64 + 登录态 JSON。gen 区分刷新前后的 token。 */
const blob = (uid: string, gen = 0) =>
  'go-keyring-base64:' + Buffer.from(`{"access_token":"t${gen}","user_info":{"user_id":${uid}}}`).toString('base64')

const home = useTempHome()

let keyring: string | null
/** 用户在浏览器里授权后，dreamina 会写进钥匙串的登录态；null 表示用户没有授权。 */
let authorized: string | null
/** 为 true 时 user_credit 会像真实 dreamina 一样刷新 token、改写钥匙串。 */
let refresh: boolean
let checkloginOutput: string
let calls: string[][]

const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })

beforeEach(() => {
  keyring = null
  authorized = null
  refresh = false
  checkloginOutput = 'OAuth 登录成功。\n'
  calls = []
  vi.spyOn(sys, 'readKeyring').mockImplementation(async () => keyring)
  vi.spyOn(sys, 'writeKeyring').mockImplementation(async (value) => {
    keyring = value
  })
  vi.spyOn(sys, 'dreamina').mockImplementation(async (args) => {
    calls.push(args)
    switch (args[0]) {
      case 'relogin':
        keyring = null
        return ok(
          'verification_uri: https://jimeng.example/cli-auth?code=1\nuser_code: u1\ndevice_code: dev1\npoll_interval: 1s\n' +
            `expires_at: ${new Date(Date.now() + 600_000).toISOString()}\n`,
        )
      case 'login':
        keyring = authorized
        return authorized ? ok(checkloginOutput) : { code: 1, stdout: '', stderr: '等待登录超时，请重试\n' }
      case 'user_credit': {
        const uid = keyring && keyringUser(keyring)
        if (!uid) return ok('未检测到有效登录态，请先执行 dreamina login\n')
        if (refresh) keyring = blob(uid, 9)
        return ok(`{"total_credit":10,"user_id":${uid},"user_name":"","vip_level":""}\n`)
      }
      case 'logout':
        keyring = null
        return ok('')
      default:
        throw new Error(`没有模拟 dreamina ${args.join(' ')}`)
    }
  })
})

const saved = (account: string) =>
  JSON.parse(readFileSync(join(home.dir, 'auth/jimeng/web', `${account}.json`), 'utf8')).scopes.main.tokens.keyring

async function login(account: string, uid: string) {
  authorized = blob(uid)
  const r = await cli('jimeng', 'auth', 'login', '-a', account)
  expect(r.code, r.stderr).toBe(0)
  return r
}

describe('jimeng：dreamina 登录态', () => {
  it('keyringUser 取出用户 ID，超出安全整数也不丢精度', () => {
    expect(keyringUser(blob('9007199254740993123'))).toBe('9007199254740993123')
    expect(keyringUser('not-a-keyring-value')).toBeNull()
  })

  it('auth login：打出授权链接，保存登录态；第一个账号成为当前账号', async () => {
    const r = await login('a', '1001')
    expect(r.stderr).toContain('https://jimeng.example/cli-auth?code=1')
    expect(r.env.data).toMatchObject({ platform: 'jimeng', account: 'a', current: true, method: 'oauth', user: { id: '1001' } })
    expect(calls).toContainEqual(['login', 'checklogin', '--device_code=dev1', expect.stringMatching(/^--poll=\d+$/)])
    expect(saved('a')).toBe(blob('1001'))
    expect(keyring).toBe(blob('1001'))
  })

  it('登录第二个账号后，钥匙串切回当前账号', async () => {
    await login('a', '1001')
    const r = await login('b', '1002')
    expect(r.env.data).toMatchObject({ account: 'b', current: false, user: { id: '1002' } })
    expect(saved('b')).toBe(blob('1002'))
    expect(keyring).toBe(blob('1001'))
  })

  it('没有授权：AUTH_REQUIRED，钥匙串恢复成当前账号', async () => {
    await login('a', '1001')
    authorized = null
    const r = await cli('jimeng', 'auth', 'login', '-a', 'b')
    expect(r.env.error.code).toBe('AUTH_REQUIRED')
    expect(keyring).toBe(blob('1001'))
  })

  it('非会员账号登录时提示不能生成', async () => {
    checkloginOutput = 'OAuth 登录成功。\n登录成功，但当前账号没有 dreamina_cli 使用权限: 仅限会员用户使用\n'
    const r = await login('a', '1001')
    expect(r.stderr).toContain('不是会员')
  })

  it('auth use：把账号写进钥匙串，之前的账号被 dreamina 刷新过的 token 先存回去', async () => {
    await login('a', '1001')
    await login('b', '1002')
    keyring = blob('1001', 5) // 期间直接用 dreamina，token 被刷新了
    const r = await cli('jimeng', 'auth', 'use', 'b')
    expect(r.env.data).toMatchObject({ account: 'b', current: true })
    expect(keyring).toBe(blob('1002'))
    expect(saved('a')).toBe(blob('1001', 5))
  })

  it('钥匙串里是没保存过的账号时，切换前提示会被覆盖', async () => {
    await login('a', '1001')
    keyring = blob('9999')
    const r = await cli('jimeng', 'auth', 'use', 'a')
    expect(r.stderr).toContain('没有保存在 catbus 的账号里')
    expect(keyring).toBe(blob('1001'))
  })

  it('auth status：校验另一个账号后切回当前账号，刷新的 token 存进那个账号', async () => {
    await login('a', '1001')
    await login('b', '1002')
    refresh = true
    const r = await cli('jimeng', 'auth', 'status', '-a', 'b')
    expect(r.env.data).toMatchObject({ logged_in: true, user: { id: '1002', avatar: null }, method: 'oauth' })
    expect(saved('b')).toBe(blob('1002', 9))
    expect(keyring).toBe(blob('1001'))
  })

  it('auth status：登录态失效时 logged_in 为 false', async () => {
    await login('a', '1001')
    vi.mocked(sys.dreamina).mockImplementation(async () => ok('未检测到有效登录态，请先执行 dreamina login\n'))
    const r = await cli('jimeng', 'auth', 'status')
    expect(r.env.data).toEqual({ logged_in: false, user: null, method: null, expires_at: null })
  })

  it('auth logout：只有钥匙串里正是这个账号时才让 dreamina 登出', async () => {
    await login('a', '1001')
    await login('b', '1002')
    await cli('jimeng', 'auth', 'logout', '-a', 'b', '-y')
    expect(calls.some((c) => c[0] === 'logout')).toBe(false)
    expect(keyring).toBe(blob('1001'))
    await cli('jimeng', 'auth', 'logout', '-a', 'a', '-y')
    expect(calls.some((c) => c[0] === 'logout')).toBe(true)
    expect(keyring).toBeNull()
  })
})

describe('jimeng：终端界面', () => {
  const jimeng = findPlatform('jimeng')!

  it('账号页切换账号：和 auth use 一样把账号写进钥匙串', async () => {
    await login('a', '1001')
    await login('b', '1002')
    await useAccount(jimeng, 'b', bufferLogger(new LogBuffer()))
    expect(await currentAccount(jimeng)).toBe('b')
    expect(keyring).toBe(blob('1002'))
  })

  it('浏览器授权：链接显示在界面里；Esc 取消时结束 dreamina 的等待，钥匙串切回当前账号', async () => {
    await login('a', '1001')
    // 用户一直不授权：dreamina 的等待只会被取消信号结束
    const base = vi.mocked(sys.dreamina).getMockImplementation()!
    let aborted = false
    vi.mocked(sys.dreamina).mockImplementation((args, signal) => {
      if (args[0] !== 'login') return base(args, signal)
      calls.push(args)
      return new Promise((_, reject) =>
        signal!.addEventListener('abort', () => ((aborted = true), reject(new Error('aborted'))), { once: true }),
      )
    })
    const s = await start({ platforms: [jimeng], columns: 100, rows: 28 })
    try {
      await s.press('a', 'n', KEYS.enter)
      await s.waitForText('在浏览器里授权登录即梦')
      const t = s.screen().join('\n')
      expect(t).toContain('https://jimeng.example/cli-auth?code=1')
      expect(keyring).toBeNull() // relogin 清掉了钥匙串
      await s.press(KEYS.esc)
      await s.waitForText('登录方式')
      // 钥匙串是取消之后在 authLogin 的 finally 里异步切回的，等它本身而不是猜时间
      await vi.waitFor(() => expect(keyring).toBe(blob('1001')))
      expect(aborted).toBe(true)
    } finally {
      s.stop()
    }
  })
})

describe('jimeng：画布可灵（离线 schema v2）', () => {
  const project = 'e0702923-c288-463a-8561-d1063ac5a070'
  const submit = '73cc2857-7f5b-49d1-86fd-d46d016ec1ff'
  const model = 'kling-fixture'
  const nodeId = 'node_1'
  const args = [project, model, nodeId]
  const run = [...args, submit, '--ceiling', '8', '--draft-version', '3']
  const invoke = (...parts: string[]) => cli('jimeng', 'kling', ...parts, '-a', 'b')
  let seen: string[][]
  let replies: Record<string, unknown>
  beforeEach(async () => {
    await login('a', '1001')
    await login('b', '1002')
    seen = []
    const node = { type: 'video', nodeId, generation: { model } }
    replies = {
      'auth status': { loggedIn: true, profile: 'b', region: 'cn' },
      'model ls': { items: [{ type: 'video', model, modes: [{ name: 't2v' }] }] },
      'node create': { node },
      'node show': { draftVersion: 3, nodes: [{ nodeId, node }] },
      'node quote': { draftVersion: 3, totalMaxCredits: 8, items: [{ nodeId, maxCredits: 8 }] },
      'node confirm': { creditCeiling: 8, creditConfirmationToken: 'fixture-grant' },
      'node run': { items: [{ nodeId, submitId: submit, state: 'accepted' }] },
      'operation status': { state: 'completed', private: 'ignored' },
    }
    vi.spyOn(canvas, 'call').mockImplementation(async (argv) => {
      expect(argv.slice(0, 5)).toEqual(['--profile', 'b', '--format', 'json', '--non-interactive'])
      const cmd = argv.slice(5)
      seen.push(cmd)
      const data = replies[cmd.slice(0, 2).join(' ')]
      return { schemaVersion: '2', ok: true, data }
    })
  })

  it('刷新目录，隔离 profile，不切换 OAuth', async () => {
    const before = keyring
    expect((await invoke('models')).env.data).toMatchObject({ available: true, models: [{ model }] })
    expect(seen[1]).toEqual(['model', 'ls', '--type', 'video', '--refresh'])
    expect(keyring).toBe(before)
  })

  it('授权错配时停止', async () => {
    replies['auth status'] = { loggedIn: true, profile: 'a', region: 'cn' }
    expect((await invoke('models')).code).toBe(3)
    expect(seen).toHaveLength(1)
  })

  it('仅别名、其他类型、其他模型和过期目录均不能运行', async () => {
    replies['model ls'] = { items: [
      { type: 'video', model: 'seedance', aliases: ['Kling'], modes: [{ name: 't2v' }] },
      { type: 'image', model, modes: [{ name: 't2v' }] },
    ] }
    expect((await invoke('models')).env.data).toEqual({ available: false, models: [] })
    expect((await invoke('submit', ...run, '-y')).code).toBe(2)
    replies['model ls'] = { items: [], staleFetchedAt: 'yesterday' }
    expect((await invoke('models')).code).toBe(7)
    expect(seen.some((a) => a[0] === 'node')).toBe(false)
  })

  it('未授权时不刷新目录，也不启动生成', async () => {
    replies['auth status'] = { loggedIn: false, profile: 'b', region: 'cn' }
    const result = await invoke('submit', ...run, '-y')
    expect(result.code).toBe(3)
    expect(result.stdout + result.stderr).toContain('可灵暂不可用')
    expect(seen).toEqual([['auth', 'status']])
  })

  it('目录无可用模式、ID 重复或名称冲突时明确不可用', async () => {
    const entry = { type: 'video', model, modes: [{ name: 't2v' }] }
    for (const items of [[], [entry, entry], [{ ...entry, modes: [] }], [{ ...entry, displayName: 'Other' }],
      [{ ...entry, model: 'seedance', displayName: 'Kling 4.5' }]]) {
      replies['model ls'] = { items }
      expect((await invoke('models')).env.data).toEqual({ available: false, models: [] })
      expect((await invoke('submit', ...run, '-y')).code).toBe(2)
    }
    expect(seen.some((a) => a[0] === 'node')).toBe(false)
  })

  it('仅支持其他模式时不预演文生视频，也不回退', async () => {
    replies['model ls'] = { items: [{ type: 'video', model, modes: [{ name: 'm2v' }] }] }
    expect((await invoke('draft', project, model, '海边')).code).toBe(2)
    expect(seen.some((a) => a[0] === 'node')).toBe(false)
  })

  it('默认只预演，保存也不运行', async () => {
    expect((await invoke('draft', project, model, '海边')).code).toBe(0)
    expect(seen.at(-1)).toContain('--dry-run')
    expect((await invoke('draft', project, model, '海边', '--save', '-y')).env.data.node_id).toBe(nodeId)
    expect(seen.at(-1)).not.toContain('--dry-run')
    expect(seen.flat()).not.toContain('--run')
  })

  it('报价不授权，提交需要确认，干跑不调用子进程', async () => {
    expect((await invoke('submit', ...run, '--dry-run')).env.data.confirm).toBe(true)
    expect((await invoke('submit', ...run)).code).toBe(2)
    expect(seen).toHaveLength(0)
    expect((await invoke('quote', ...args)).env.data).toEqual({ max_credits: 8, draft_version: 3 })
    expect(seen.at(-1)?.[1]).toBe('quote')
  })

  it('拒绝超额、过期版本和节点模型不符', async () => {
    expect((await invoke('submit', ...run.map((x) => x === '8' ? '7' : x), '-y')).code).toBe(2)
    expect((await invoke('submit', ...run.map((x) => x === '3' ? '2' : x), '-y')).code).toBe(2)
    replies['node show'] = { draftVersion: 3, nodes: [{ nodeId, node: { nodeId, type: 'video', generation: { model: 'seedance' } } }] }
    expect((await invoke('submit', ...run, '-y')).code).toBe(2)
    expect(seen.flat()).not.toContain('confirm')
  })

  it('拒绝模糊 ID、多节点选择和不完整报价', async () => {
    expect((await invoke('quote', project, 'kling', nodeId)).code).toBe(2)
    expect((await invoke('quote', project, model, 'node_1,node_2')).code).toBe(2)
    replies['node quote'] = { draftVersion: 3, totalMaxCredits: 0, items: [{ nodeId, error: {} }] }
    expect((await invoke('submit', ...run, '-y')).code).toBe(7)
    expect(seen.flat()).not.toContain('confirm')
  })

  it('批准后再次读取，发现草稿改变就不运行', async () => {
    const first = replies['node show'] as object
    let reads = 0
    Object.defineProperty(replies, 'node show', { get: () => ++reads === 1 ? first : { ...first, draftVersion: 4 } })
    expect((await invoke('submit', ...run, '-y')).code).toBe(2)
    expect(seen.flat()).toContain('confirm')
    expect(seen.flat()).not.toContain('run')
  })

  it('在批准上限内仅提交一次，输出不含批准凭据', async () => {
    const r = await invoke('submit', ...run, '-y')
    expect(r.env.data).toEqual({ submit_id: submit, state: 'accepted' })
    expect(seen.map((a) => a[1])).toEqual(['status', 'ls', 'show', 'quote', 'confirm', 'show', 'run'])
    expect(seen.at(-1)).toContain(submit)
    expect(r.stdout + r.stderr).not.toContain('fixture-grant')
  })

  it('受理结果未知时不重试，查询无需重新发现模型', async () => {
    replies['node run'] = {}
    expect((await invoke('submit', ...run, '-y')).code).toBe(7)
    expect(seen.filter((a) => a[1] === 'run')).toHaveLength(1)
    seen = []
    expect((await invoke('status', project, submit)).env.data).toEqual({ state: 'completed' })
    expect(seen).toEqual([['auth', 'status'], ['operation', 'status', submit, '--project-id', project]])
  })
})
