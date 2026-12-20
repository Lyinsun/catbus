# 即梦（web 端）

| 项 | 值 |
|---|---|
| 平台 id | `jimeng`（端：web） |
| 别名 | `dreamina` |
| `item` 指 | 作品（目前没有 item 命令；3D 生成用 `model`） |
| 上游仓库 | 无（封装即梦官方 CLI `dreamina` 的登录态；3D 生成直接对接即梦网页版接口） |
| 接口来源 | 记录在 [`src/platforms/jimeng/UPSTREAM`](../../src/platforms/jimeng/UPSTREAM) |
| 端 | web ✓ · app ○ 规划中 · pc ○ 规划中 |
| 命令（web） | 已实现 9 条（✓ 9 · ◐ 0），规划中 ○ 0 条 |
| 系统 | 只支持 macOS；需要先装好 `dreamina`，`dreamina -h` 能运行 |

即梦官方 CLI `dreamina` 能出图、出视频、查任务和积分，但同一时间只能登录一个账号，换账号要重新在浏览器里授权。catbus 给它补上多账号：每个账号登录一次，之后用 `auth use` 切换。

**边界**：出图、出视频、查任务、查积分都直接运行 `dreamina`，用的是 catbus 当前账号的登录态，catbus 不注册对应命令。唯一的例外是 `dreamina` 没有的 3D 生成（见下面「3D 生成」），catbus 直接调即梦网页版接口。规范见 [AGENTS.md 5.6](../../AGENTS.md#56-代管外部-cli-的登录态)。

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

## 3D 生成（Seed3D 3.0）

即梦网页版「生成 → 3D 生成」的图生 3D：1~6 张同一主体的多视角图 → 带 PBR 贴图的 3D 模型（GLB、OBJ、FBX 等，取值以 `model options` 为准）。`dreamina` 1.4.22 没有 3D 命令，它的授权会话调网页版生成接口会被拒（`3018 permission denied`），所以 3D 生成要单独导入网页版登录态。

```bash
# 1. 在已登录 jimeng.jianying.com 的浏览器里复制 Cookie 请求头（开发者工具 → 网络 → 任一 /mweb/ 请求），存成文件
catbus jimeng auth login -a work --method cookie --scope web --cookie @jimeng-cookie.txt

# 2. 看可用的模型和参数
catbus jimeng model options

# 3. 先预览（读模型目录、补默认值、打印请求，不上传、不扣积分）
catbus jimeng model create --image front.png --image right.png --image back.png --view front,right,back --preview

# 4. 提交并等待、下载
catbus jimeng model create --image front.png --image right.png --image back.png --view front,right,back \
  --format glb --wait --dir out/
catbus jimeng model get <id>              # 不加 --wait 时用它查进度
catbus jimeng model download <id> --dir out/
```

- cookie 存进账号的 `scopes.web`，和 `dreamina` 的登录态互不影响。账号里已经有 `dreamina` 登录态时，导入的 cookie 必须是同一个即梦用户。
- `--view` 依次对应每张 `--image`，取值 front、back、left、right、top、bottom，可以用逗号分隔；不给时按这个顺序。Seed3D 要求有 front。
- `--geometry`、`--texture`、`--material`、`--format` 不给时用模型的默认值；不在 `model options` 列出的取值里时报 `USAGE`。
- 输出 `Model3D`：`status` 为 `queued` / `generating` / `succeeded` / `failed`，`cost` 是提交前后的积分差，`files` 是模型文件（OBJ 等格式另有贴图、材质）。
- `model download` 把主文件存为 `jimeng_<id>.<格式>`，附属文件按相对路径放进 `jimeng_<id>/`。已有文件默认跳过，`--overwrite` 覆盖。

## 支持的命令

✓ 已实现。

| 命令 | 状态 | 说明 |
|---|---|---|
| `auth login` | ✓ | 浏览器授权（`oauth`），保存 `dreamina` 的登录态；`--method cookie --scope web` 导入网页版 cookie（3D 生成用）。 |
| `auth status` | ✓ | 用 `dreamina user_credit` 在线校验。 |
| `auth list` | ✓ | 本平台、本端的账号（由 core 提供）。 |
| `auth use` | ✓ | 切换当前账号，同时把登录态写进钥匙串（由 core 提供，平台钩子写钥匙串）。 |
| `auth logout` | ✓ | 删除本地凭证；钥匙串里正是这个账号时，同时运行 `dreamina logout`。 |
| `model create` | ✓ | 图生 3D：上传 1~6 张多视角图并提交（默认 Seed3D 3.0），`--wait` / `--dir` / `--preview`。 |
| `model options` | ✓ | 可用的 3D 模型和参数取值。 |
| `model get` | ✓ | 查询 3D 任务。 |
| `model download` | ✓ | 下载模型文件。 |

## 已知限制

- 同一时间只有一个账号生效，不能两个账号同时运行 `dreamina`。定时任务和手动操作共用同一个当前账号，切换后记得切回。
- 不要绕过 catbus 用 `dreamina login` / `relogin` 换账号：新登录的账号没有保存在 catbus 里，下次 `auth use` 时会被覆盖。
- 只支持 macOS。其他系统上 `dreamina` 的凭据存储还没有适配，执行报 `UNSUPPORTED`。
- 找不到 `dreamina` 命令时报 `ERROR`，提示先安装即梦官方 CLI。
