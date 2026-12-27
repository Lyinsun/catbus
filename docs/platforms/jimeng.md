# 即梦（web 端）

| 项 | 值 |
|---|---|
| 平台 id | `jimeng`（端：web） |
| 别名 | `dreamina` |
| `item` 指 | 作品（目前没有 item 命令） |
| 上游仓库 | 无（封装即梦官方 CLI `dreamina` 的登录态） |
| 接口来源 | 记录在 [`src/platforms/jimeng/UPSTREAM`](../../src/platforms/jimeng/UPSTREAM) |
| 端 | web ✓ · app ○ 规划中 · pc ○ 规划中 |
| 命令（web） | 已实现 10 条（✓ 10 · ◐ 0），规划中 ○ 0 条 |
| 系统 | 只支持 macOS；需要先装好 `dreamina`，`dreamina -h` 能运行 |

即梦官方 CLI `dreamina` 能出图、出视频、查任务和积分，但同一时间只能登录一个账号，换账号要重新在浏览器里授权。catbus 给它补上多账号：每个账号登录一次，之后用 `auth use` 切换。

**刻意边界**：catbus 不调用即梦的网页接口，画布可灵通过官方 `dreamina-canvas` 调用。普通任务仍直接运行 `dreamina`，用的是 catbus 当前账号的登录态。规范见 [AGENTS.md 5.6](../../AGENTS.md#56-代管外部-cli-的登录态)。

## 登录

```bash
catbus jimeng auth login -a work
```

- 只有浏览器授权一种方式（`--method oauth`，默认）。命令在 stderr 打出授权链接，在**已登录要保存的那个即梦账号**的浏览器里打开，点「同意」。授权链接约 10 分钟有效，命令会一直等到授权完成或链接过期。
- 登录哪个账号由浏览器里当前登录的即梦账号决定。要保存第二个账号，先在浏览器里换成第二个账号再打开新的链接。
- `dreamina` 只允许会员调用生成命令。非会员账号能登录、能查积分，登录时 stderr 会提示。
- 登录会先清掉 `dreamina` 原来的登录态。如果那个登录态还没有保存到 catbus 的任何账号下，stderr 会警告它将被覆盖；想保留它，就先用 `auth login` 把那个账号也登录一遍。

## 切换与使用

```bash
catbus jimeng auth login -a work        # 打开 stderr 里的链接，用 work 账号授权
catbus jimeng auth login -a personal    # 浏览器换成 personal 账号后，再打开新的链接授权
catbus jimeng auth use work
dreamina user_credit                    # work 账号的积分
catbus jimeng auth use personal
dreamina text2image --prompt "一只橘猫" --resolution_type 2k   # 用 personal 账号的积分
```

- `auth use <账号>` 把这个账号的登录态写进 `dreamina` 的存储（macOS 钥匙串），之后直接运行 `dreamina` 就是这个账号。
- `auth status -a <账号>` 用 `dreamina user_credit` 在线校验这个账号，结束后切回当前账号。
- `auth list` 只读本地记录，不联网。即梦账号没设昵称时 `user.name` 为 `null`，按 `user.id` 区分。
- `dreamina` 会自己刷新 token 并改写钥匙串。catbus 每次切换前，先把钥匙串里的最新内容存回它所属的账号，所以切换不会丢掉刷新后的 token。

## 支持的命令

✓ 已实现。

| 命令 | 状态 | 说明 |
|---|---|---|
| `auth login` | ✓ | 浏览器授权（`oauth`），保存 `dreamina` 的登录态。 |
| `auth status` | ✓ | 用 `dreamina user_credit` 在线校验。 |
| `auth list` | ✓ | 本平台、本端的账号（由 core 提供）。 |
| `auth use` | ✓ | 切换当前账号，同时把登录态写进钥匙串（由 core 提供，平台钩子写钥匙串）。 |
| `auth logout` | ✓ | 删除本地凭证；钥匙串里正是这个账号时，同时运行 `dreamina logout`。 |
| `kling models` | ✓ | 刷新视频目录，列出可灵模型 ID 和模式。 |
| `kling draft <project> <model> <prompt>` | ✓ | 预演文生视频，确认并加 `--save` 才保存。 |
| `kling quote <project> <model> <node>` | ✓ | 只读报价，返回 max_credits 和 draft_version。 |
| `kling submit <project> <model> <node> <submit>` | ✓ | 重新报价，校验版本和上限，确认后执行一次。 |
| `kling status <project> <submit>` | ✓ | 查询一次 operation 状态，不需要模型仍在目录。 |

## 画布可灵

[即梦官网](https://jimeng.jianying.com/)展示 Kling 4.5。网页展示不能证明当前账号已开通 CLI。另装官方 `dreamina-canvas` 1.6.1，并确认已有 Catbus 账号和同名画布 profile 均已授权。两者身份独立，使用前请在画布核实实际用户、项目和消费空间。Catbus 不迁移凭据、不发起画布登录，也不切换普通 CLI 的钥匙串。

```bash
catbus jimeng kling models -a work
# PROJECT 为项目 UUID，MODEL 从上一步逐字复制，需有 t2v 模式
catbus jimeng kling draft "$PROJECT" "$MODEL" "海边落日" -a work
# 下行确认后写入草稿，不触发生成。也可使用已有的可灵视频节点
catbus jimeng kling draft "$PROJECT" "$MODEL" "海边落日" -a work --save
catbus jimeng kling quote "$PROJECT" "$MODEL" "$NODE" -a work
# 仅演示参数校验。全局 --dry-run 不调用画布，不报价、不授权
catbus jimeng kling submit "$PROJECT" "$MODEL" "$NODE" "$SUBMIT" -a work --draft-version "$VERSION" --ceiling "$LIMIT" --dry-run
catbus jimeng kling status "$PROJECT" "$SUBMIT" -a work
```

- `available: false` 表示本次视频目录未找到可识别的可灵。仅接受唯一的视频模型 ID，显示名存在时须明确标识 Kling 或可灵，且至少有一个模式。仅别名命中、名称冲突和重复 ID 均不算可用。登录缺失、过期目录或 CLI 异常会报错。不要改用 Seedance 或猜测 ID。
- 保存草稿前的预演会在线刷新目录，然后让官方 CLI 本地校验。只对已保存节点报价。VERSION 取报价的 draft_version，LIMIT 是用户批准的整数积分上限，SUBMIT 是本次请求独有且须事先保存的 UUID。
- **实际提交可能扣积分**。仅在用户批准后移除 `--dry-run` 并交互确认，非交互还需 `-y`。模型不符、报价变更超限或草稿版本变化都会停止。服务端上限约束金额，运行依据最新草稿，核对到运行之间无法原子锁定，期间请勿并发修改。结果不明时用原 UUID 查询，避免重复消费。
- 仅输出所需业务字段。官方 CLI 的批准参数可能被本机有权限查看进程的用户看到，请在可信机器上使用。

## 已知限制

- 同一时间只有一个账号生效，不能两个账号同时运行 `dreamina`。定时任务和手动操作共用同一个当前账号，切换后记得切回。
- 不要绕过 catbus 用 `dreamina login` / `relogin` 换账号：新登录的账号没有保存在 catbus 里，下次 `auth use` 时会被覆盖。
- 只支持 macOS。其他系统上 `dreamina` 的凭据存储还没有适配，执行报 `UNSUPPORTED`。
- 找不到 `dreamina` 命令时报 `ERROR`，提示先安装即梦官方 CLI。
