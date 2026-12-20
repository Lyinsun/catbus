import { endpointFlag, getCurrent, listAccounts, readCredential } from '../../../core/auth-store.js'
import { CatbusError } from '../../../core/errors.js'
import { cookieCredential, finishLogin, freshCredential, showLink } from '../../../core/login.js'
import * as n from '../../../core/normalize.js'
import type { HandlerContext } from '../../../core/registry.js'
import type { Account, AuthStatus, Credential } from '../../../core/schemas.js'
import { currentUser, keyringUser, requestLogin, sys, waitLogin } from './dreamina.js'
import { Web } from './model3d.js'

export { modelCreate, modelDownload, modelGet, modelOptions } from './model.js'

type Ctx = HandlerContext

/** 钥匙串那一项的内容存在 tokens.keyring 里。 */
const keyringOf = (credential: Credential) => credential.scopes.main?.tokens.keyring as string | undefined

function loginHint(ctx: Ctx, account: string | null): string {
  return `catbus ${ctx.platform.id} auth login${account ? ` -a ${account}` : ''}${endpointFlag(ctx.endpoint)}`
}

/**
 * 把钥匙串里的登录态存回它所属的账号：dreamina 刷新 token 后会改写钥匙串，catbus 存的那份就旧了。
 * 返回所属的账号名；不属于任何账号时返回 null。
 */
async function syncBack(ctx: Ctx): Promise<string | null> {
  const value = await sys.readKeyring()
  if (!value) return null
  const uid = keyringUser(value)
  const owner = uid ? (await listAccounts(ctx.platform.id, ctx.endpoint)).find((a) => a.user?.id === uid) : undefined
  if (!owner) {
    ctx.log.warn(`钥匙串里的即梦登录态（用户 ${uid ?? '未知'}）没有保存在 catbus 的账号里，会被覆盖；要保留请用 auth login 登录到一个账号名下`)
    return null
  }
  const credential = owner.account === ctx.account ? ctx.credential : await readCredential(ctx.platform.id, ctx.endpoint, owner.account)
  if (credential && keyringOf(credential) !== value) {
    credential.scopes.main!.tokens.keyring = value
    await ctx.saveCredential(credential)
  }
  return owner.account
}

/** 让钥匙串里是这个账号的登录态。 */
async function activate(ctx: Ctx, credential: Credential): Promise<void> {
  const value = keyringOf(credential)
  if (!value) throw new CatbusError('AUTH_REQUIRED', `账号 ${credential.account} 没有即梦登录态`, { hint: loginHint(ctx, credential.account) })
  if ((await syncBack(ctx)) !== credential.account) await sys.writeKeyring(value)
}

/** 钥匙串里应当始终是当前账号（AGENTS 5.6）。 */
async function activateCurrent(ctx: Ctx): Promise<void> {
  const current = await getCurrent(ctx.platform.id, ctx.endpoint)
  const credential = current && (await readCredential(ctx.platform.id, ctx.endpoint, current))
  if (credential) await activate(ctx, credential)
}

export async function authLogin(ctx: Ctx): Promise<Account> {
  if (ctx.options.method === 'cookie' || ctx.options.scope === 'web') return loginWebCookie(ctx)
  await syncBack(ctx)
  try {
    const request = await requestLogin()
    const hint = `请在浏览器里打开下面的链接，用要登录的即梦账号确认授权（${new Date(request.expiresAt).toLocaleTimeString()} 前有效）`
    // 界面里链接单独显示、可按 o 打开；CLI 里和以前一样打到 stderr
    showLink(request.uri, hint, `${hint}：\n${request.uri}`, '在浏览器里授权登录即梦')
    // 界面里取消登录时 ctx.signal 触发，结束 dreamina 的等待，finally 里把钥匙串切回当前账号
    const output = await waitLogin(request, ctx.signal)
    const user = await currentUser()
    const value = await sys.readKeyring()
    if (!user || !value) {
      throw new CatbusError('AUTH_REQUIRED', '即梦登录没有完成', { hint: loginHint(ctx, ctx.account), detail: output.trim().split('\n').at(-1) })
    }
    if (output.includes('仅限会员')) ctx.log.warn('这个即梦账号不是会员：dreamina 只允许会员调用生成命令')
    const credential = freshCredential(ctx, 'oauth')
    credential.scopes.main!.tokens.keyring = value
    return await finishLogin(ctx, credential, user)
  } finally {
    // 登录会占用钥匙串；当前账号不是刚登录的这个时切回去
    await activateCurrent(ctx)
  }
}

/**
 * 网页版登录态（`--method cookie --scope web`）：导入到已有账号的 scopes.web，3D 生成用它（AGENTS 4.7、5.6）。
 * 账号里已有 dreamina 登录态时，要求是同一个即梦用户。
 */
async function loginWebCookie(ctx: Ctx): Promise<Account> {
  if (ctx.options.method !== 'cookie') throw new CatbusError('USAGE', '网页版登录态只能用 cookie 导入', { hint: 'catbus jimeng auth login --method cookie --scope web --cookie @<cookie 文件>' })
  const imported = cookieCredential(ctx, '.jianying.com')
  const cookies = imported.scopes.main!.cookies
  if (!cookies.some((c) => c.name === 'sessionid' || c.name === 'sessionid_ss')) {
    throw new CatbusError('USAGE', 'cookie 里没有 sessionid', { hint: '在已登录 jimeng.jianying.com 的浏览器里复制完整的 Cookie 请求头' })
  }
  const account = ctx.account ?? 'default'
  const existing = await readCredential(ctx.platform.id, ctx.endpoint, account).catch(() => null)
  const credential = existing ?? freshCredential(ctx, 'cookie')
  const previous = credential.scopes.web
  credential.scopes.web = { cookies, tokens: {} }
  const web = new Web({ ...ctx, account, credential })
  let me: { id: string; name: string | null }
  try {
    me = await web.me()
  } catch (err) {
    if (previous) credential.scopes.web = previous
    else delete credential.scopes.web
    throw err
  }
  if (credential.user && credential.user.id !== me.id) {
    throw new CatbusError('USAGE', `网页登录的是另一个即梦用户（${me.name ?? me.id}），账号 ${account} 是 ${credential.user.name ?? credential.user.id}`, {
      hint: '用 -a <新名字> 导入，或在浏览器里换成同一个即梦账号',
    })
  }
  return finishLogin(ctx, credential, credential.user ?? { id: me.id, name: me.name, url: null, avatar: null })
}

export async function authStatus(ctx: Ctx): Promise<AuthStatus> {
  const off: AuthStatus = { logged_in: false, user: null, method: null, expires_at: null }
  if (!keyringOf(ctx.credential)) {
    // 只导入了网页登录态的账号：校验网页登录态
    const web = new Web(ctx)
    if (!web.loggedIn) return off
    try {
      const me = await web.me()
      return { logged_in: true, user: n.accountUser({ id: me.id, name: me.name, url: null, avatar: null }, null), method: ctx.credential.method, expires_at: null }
    } catch {
      return off
    }
  }
  await activate(ctx, ctx.credential)
  try {
    const user = await currentUser()
    await syncBack(ctx)
    // dreamina user_credit 只给 user_id / user_name，没有头像
    return user ? { logged_in: true, user: n.accountUser(user, null), method: ctx.credential.method, expires_at: null } : off
  } finally {
    await activateCurrent(ctx)
  }
}

/** `auth use` 的钩子：把要切换到的账号写进钥匙串。只导入了网页登录态的账号没有 dreamina 登录态，只提示、不动钥匙串。 */
export async function use(ctx: Ctx): Promise<void> {
  if (!keyringOf(ctx.credential) && ctx.credential.scopes.web?.cookies.length) {
    ctx.log.warn(`账号 ${ctx.credential.account} 只有即梦网页版的登录态，dreamina 仍是原来的账号`)
    return
  }
  await activate(ctx, ctx.credential)
}

/** `auth logout` 的钩子：钥匙串里正是这个账号时，让 dreamina 也登出。 */
export async function serverLogout(ctx: Ctx): Promise<void> {
  const value = await sys.readKeyring()
  if (value && keyringUser(value) === ctx.credential.user?.id) await sys.dreamina(['logout'])
}
