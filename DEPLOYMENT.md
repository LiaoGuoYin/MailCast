# MailCast 部署指南

MailCast 默认以公开 Deploy Button 模板运行。基础部署会创建 Worker、Static Assets、D1 和 Workers AI，并先使用 `workers.dev` 地址。Email Routing、Resend 发信和自定义域名在基础实例可访问后再配置。

## Deploy Button

公开仓库可以使用以下链接：

```text
https://deploy.workers.cloudflare.com/?url=https://github.com/LiaoGuoYin/MailCast
```

部署页面会读取 `wrangler.toml`：

- 自动创建并绑定新的 D1 数据库。
- 执行 `package.json` 中的 `deploy` 脚本，先应用 D1 migrations，再部署 Worker。
- 创建用户自己的 GitHub 仓库并配置 Workers Builds。

部署时如提示配置 `ADMIN_PASSWORD`，请填写自己的管理员密码。若 Worker 已创建但未配置密码，按下方“管理密码与忘记密码”在 Cloudflare 控制台设置 Secret 并部署，再打开 `*.workers.dev` 登录。

## 手动部署

### 1. 准备

```bash
pnpm install
pnpm exec wrangler login
```

无需手动创建 D1。`wrangler.toml` 中的 D1 只声明了 `DB` binding，不含数据库名称和 ID：

- 已有 Worker：沿用它当前绑定的 D1。
- 新 Worker：首次部署时由 Wrangler 自动创建数据库。部署脚本会先部署，再执行 migrations。

### 2. 部署并首次登录

```bash
pnpm typecheck
pnpm test
pnpm run deploy:dry-run
pnpm run deploy
```

必须写成 `pnpm run deploy`：`pnpm deploy` 是 pnpm 的内置命令，不会执行本项目的部署脚本。

部署脚本会使用 `package.json` 版本号和当前 Git commit 为 Worker Version 打 tag；控制台底部据此显示线上版本、Commit 和部署时间。Workers Builds 自动提供 Commit SHA，本地手动部署则读取当前 Git HEAD，并要求先提交所有改动，避免线上代码与显示的 Commit 不一致。

部署前，为目标 Worker 配置 `ADMIN_PASSWORD` Secret；已有 Worker 可直接按下方步骤设置。首次手动部署若尚未创建 Worker，可先在 Cloudflare 网页创建同名 Worker 并设置 Secret，再运行部署命令。部署后使用该密码登录。

### 3. 部署到指定 Worker

`wrangler.toml` 中的 Worker 名称是 `mailcast`。部署到其他名称的 Worker 时，传入 `--name`：

```bash
pnpm run deploy -- --name mailcast-smoke
```

部署脚本会读取该 Worker 线上绑定的 D1，用临时配置（`.wrangler/deploy/migrate.toml`，执行后删除）执行 migrations，再部署。登录账号能访问多个 Cloudflare 账户时，用 `CLOUDFLARE_ACCOUNT_ID=<账户 ID>` 指定账户。

`keep_vars = true` 会保留控制台中设置的变量；自定义域名在控制台管理，部署不会改动。

### 4. 用本地配置部署已有实例

仓库中的 `wrangler.toml` 是所有实例共用的模板，不包含 Email Sending 等实例专属配置。实例需要模板以外的 binding（例如 `send_email`）时，在仓库根目录复制一份 `wrangler.<实例>.toml`（`.gitignore` 已排除 `wrangler.*.toml`），填入该实例的配置，再通过 `-c` 指定：

```bash
pnpm run deploy:dry-run -- -c wrangler.prod.toml
pnpm run deploy -- -c wrangler.prod.toml
```

部署脚本会把 `-c` 同时传给 D1 migrations 和 `wrangler deploy`。

- 配置文件必须放在仓库根目录：`main` 和 `assets` 的路径相对配置文件解析。
- 本地配置要跟上模板的变化。模板新增的段落不会自动出现在本地配置里，漏掉时部署会成功，但功能静默失效。每次升级前与 `wrangler.toml` 对比，至少保证：
  - `assets.run_worker_first` 包含 `"/api/*"`、`"/mcp"`、`"/.well-known/oauth-*"` 和 `"/.well-known/openid-configuration"`。缺少 `/mcp` 时，Agent MCP 请求会被静态资源层拦截并返回 `405`；缺少后两项时，OAuth 发现请求会拿到控制台的 HTML，ChatGPT 无法连接。
  - 包含 `[triggers]` 的 `crons = ["*/15 * * * *"]`。缺少时，定时清理、邮件保留期和自动重试都不会运行。部署输出中应出现 `schedule: */15 * * * *`。
- 本地配置中的 bindings 和 vars 必须与线上一致。`wrangler deploy` 以配置文件为准，缺少的 binding（例如 `send_email`）会从线上 Worker 中移除。不确定线上配置时，先用 `wrangler versions view <版本 ID> --name <Worker 名>` 查看当前版本的 bindings。
- 登录账号能访问多个 Cloudflare 账户时，在配置中写明 `account_id`，避免部署到错误的账户。
- 该文件不进入 Git，换机器前请另行备份。

## 多实例自动更新（Workers Builds）

每个实例的 Worker 各自连接公开仓库。推送到 `main` 后，所有已连接的实例自动构建并部署，仓库中不保存任何实例配置。

在 Cloudflare 控制台为每个 Worker 设置：

1. 打开 **Workers & Pages**，选择该实例的 Worker → **Settings → Build**。
2. **Git repository** 连接 `LiaoGuoYin/MailCast`，**Branch** 选 `main`。
3. **Build command** 留空，**Deploy command** 填 `pnpm run deploy`，**Root directory** 为 `/`。
4. 保存后触发一次构建，在构建日志中确认出现 `迁移 <Worker 名> 的 D1 数据库` 和 `env.DB (inherited)`。

说明：

- Workers Builds 通过 `WRANGLER_CI_OVERRIDE_NAME` 传入 Worker 名称。部署脚本把它作为 `--name` 传给 Wrangler，因此不会因名称与 `wrangler.toml` 不一致而向仓库提交修改名称的 PR。
- 构建 Token 需要 D1 编辑权限才能执行 migrations。若构建日志在迁移步骤报权限错误，在 **Build → API token** 中为 Token 加上 **D1 Edit**。
- 自动部署使用模板配置，会移除模板之外的 binding。需要 `send_email` 等实例专属 binding 的实例，不要连接 Workers Builds，继续按上方“用本地配置部署已有实例”手动部署。

## 管理密码与忘记密码

管理员密码唯一来源是 Worker 运行时的 `ADMIN_PASSWORD` **Secret**，不是 Workers Builds 的构建变量，也不是普通 Text 变量。

1. 打开 Cloudflare → **Workers & Pages**，选择自己的 MailCast Worker。
2. 进入 **Settings → Variables and Secrets**。
3. 添加或编辑 `ADMIN_PASSWORD`，类型选择 **Secret**，输入新密码（8–256 位，不含空白字符）。
4. 保存并 **Deploy**，确保携带新 Secret 的版本承接全部生产流量。
5. 回到 MailCast，用新密码登录。忘记密码时重复以上步骤，无需旧密码或终端。

Secret 保存后无法回显，请使用密码管理器保存。未配置或配置无效时，管理 API 拒绝访问，登录页提示配置密码；邮件接收不依赖管理员密码。

MailCast 内不再提供改密入口。D1 只保存与当前 Secret 绑定的随机会话校验值，不保存新的管理员密码哈希。改成不同的新密码后，旧会话无法在新版本中验证；旧记录会在过期清理时移除。重新使用原来的密码或回滚到携带旧 Secret 的版本，可能使尚未过期的对应会话恢复有效，因此重置时应使用全新的密码，并切换全部流量。

### 从 D1 密码迁移

升级前先在现有 Worker 上配置 `ADMIN_PASSWORD` Secret，再部署本版本。旧版代码仍使用原 D1 密码；新代码上线后只接受 Secret 中的密码，旧登录会话失效。D1 中已有的 `settings.auth_token` 不再读取，无需手动删除，也无需新增数据库迁移。旧 `auth:set:*` 命令及写入 D1 的脚本已移除。

## 配置收件域名

先确认 Worker Web 控制台和 D1 可用，再启用 Email Routing。

主域名没有其他邮件服务时：

```bash
pnpm exec wrangler email routing enable example.com
pnpm exec wrangler email routing dns get example.com
```

主域名已有 MX 时，不要直接接管主域名；在 Cloudflare Dashboard 的 `Email Routing → Settings → Subdomains` 中启用独立收件子域名。

最后将 Catch-all 或指定地址设置为 `Send to a Worker`，目标选择部署出的 MailCast Worker。Cloudflare 不会重新投递切换前已经进入其他目标的邮件。

## 配置邮件转发（默认 Resend）

邮件目标不需要在 Email Routing 中逐个验证。MailCast 默认通过 Resend API，把收到的邮件重新发送到任意有效邮箱。每个 MailCast 实例建议使用独立的 Resend 发信域名和 API Key，后续停用或轮换时不会影响其他实例。

下面以这组配置为例：

```text
控制台地址：https://mail.example.com
Resend 发信域名：mail.example.com
发件地址：forwarder@mail.example.com
```

控制台地址和发信域名可以不同。这里使用相同地址只是为了减少需要维护的域名。

### 1. 确认 Resend 域名额度

在 Resend 的 Domains 页面查看当前套餐还能添加多少个域名。如果额度已满，可以删除不再使用的域名，或升级套餐后保留多个域名。套餐价格和额度可能调整，以 Resend 页面显示为准。

删除旧域名前先确认没有其他应用仍在用它发信。删除后，以该域名为 From 的邮件不能继续发送；只限定到该域名的 API Key 也应一并删除。

### 2. 添加发信域名

在 Resend 中添加：

```text
mail.example.com
```

这里验证的是完整的发信域名。后续发件地址必须使用同一个域名，例如 `forwarder@mail.example.com`，不能改成 `forwarder@example.com`。

Resend Inbound 与 MailCast 收信无关，不要启用。收信仍由 Cloudflare Email Routing 负责。

### 3. 添加 Resend 生成的 DNS 记录

Resend 会为新域名生成 SPF、DKIM 和 Return-Path 记录。常见形式如下，表中的名称只用于说明结构：

| 类型 | Cloudflare 中常见的名称 | 内容 |
| --- | --- | --- |
| MX | `send.mail` | 复制 Resend 生成的目标和优先级 |
| TXT | `send.mail` | 复制 Resend 生成的 SPF |
| TXT | `resend._domainkey.mail` | 复制 Resend 生成的 DKIM 公钥 |

在 Cloudflare 的 `example.com` DNS 区域中添加这些记录，TTL 保持 `Auto`。名称和内容必须以 Resend 当前页面生成的值为准，不要从本文或其他域名复制。Cloudflare 输入框使用相对名称时填 `send.mail`；如果填完整域名，要确认没有被拼成 `send.mail.example.com.example.com`。

不要修改 `example.com` 根域现有的 MX，也不要删除 Cloudflare Email Routing 的收件记录。Resend 的 MX 位于 `send.mail.example.com`，只负责退信和 Return-Path，不会接管根域收信。

如果相同名称和类型的记录已经存在，先比较用途和内容，不要直接覆盖。添加完成后可以检查权威 DNS：

```bash
dig +short MX send.mail.example.com
dig +short TXT send.mail.example.com
dig +short TXT resend._domainkey.mail.example.com
```

回到 Resend 刷新状态，等域名显示为 `Verified` 后再继续。DNS 控制台中已经出现记录，不代表 Resend 的查询节点已经同步。

### 4. 创建实例专用 API Key

域名验证通过后创建 API Key：

```text
Name: MailCast Production
Permission: Sending access
Domain: mail.example.com
```

如果同一账户运行多个 MailCast 实例，为每个实例单独创建 Key，并限制到各自的域名。不要把 Key 写进仓库、终端命令、部署日志或聊天记录。Resend 只在创建时显示完整 Key，打开 MailCast 设置页面后直接粘贴。

### 5. 保存 MailCast 发信设置

登录 MailCast，打开“设置 → 邮件发送”，填写：

```text
Provider: Resend
API Key: re_...
发件地址：forwarder@mail.example.com
```

发件地址字段只填写邮箱地址。发送时 MailCast 会自动使用 `MailCast` 作为显示名称，最终的 From 为：

```text
MailCast <forwarder@mail.example.com>
```

Resend API Key 会以明文保存在当前实例的 D1 `settings` 表中，管理 API 和网页不会再次返回完整 Key。请限制管理员访问并保护 D1 导出和备份。

Resend 的免费套餐有月度和每日发送上限，具体额度以套餐页面为准。全收域名收到的垃圾邮件可能触发大量转发并快速消耗额度。

发件地址按以下顺序选择：

1. MailCast 设置页面保存的地址。
2. 可选环境变量 `EMAIL_FROM_ADDRESS`。
3. 默认的 `forwarder@收到邮件的域名`。

默认地址不需要真实邮箱账号，但它所属的域名必须已经在 Resend 完成验证。如需环境变量覆盖，可在 `wrangler.toml` 添加：

```toml
[vars]
EMAIL_FROM_ADDRESS = "notify@example.com"
```

未配置 Resend API Key 时，收件存储、Telegram 和 Bark 仍可使用；自动和手动邮件发送会记录为失败并提示进入设置页完成配置。

### 6. 验收收取、保存和转发

从外部邮箱向 MailCast 管理的地址发送一封真实邮件，依次确认：

1. Cloudflare Email Routing 将邮件交给 MailCast Worker。
2. MailCast 邮件列表中能看到 HTML、纯文本和 Raw。
3. 下游记录显示邮件转发成功，没有 Resend 错误。
4. 目标邮箱收到转发邮件，From 域名为 `mail.example.com`。

还可以在目标邮件头中检查 SPF、DKIM 和 DMARC。SPF、DKIM 应通过，DKIM 域名应与 `mail.example.com` 对齐。

DMARC 不属于 Resend 域名验证的必填记录。需要观察投递情况时，可以为 `_dmarc.mail.example.com` 添加 `p=none` 策略并接收报告；报告稳定前不要直接改成 `quarantine` 或 `reject`。DMARC 内容和报告地址应由当前域名的管理工具生成，不要复制其他域名的 `rua` 地址。

### 常见问题

- **`The mail.example.com domain is not verified`**：Resend 尚未把该域名标记为 `Verified`，或 MailCast 的发件地址使用了另一个域名。检查 Resend Domains 页面、三条 DNS 记录和发件地址后重试。
- **`The example.com domain is not verified`**：发件地址很可能写成了 `forwarder@example.com`。如果 Resend 验证的是 `mail.example.com`，发件地址也必须以 `@mail.example.com` 结尾。
- **Resend 一直显示 Pending**：分别查询 MX、SPF 和 DKIM 的完整域名，确认记录发布到了正确的 Cloudflare DNS 区域，名称没有重复拼接，内容也没有多余引号或截断。
- **邮件能保存但转发失败**：收信和转发是两条独立链路。先在 MailCast 下游记录中查看 Resend 返回的错误，再检查 API Key 权限、域名限制、发件地址和套餐额度。

## 可选：Cloudflare Email Sending

如果已经使用 Workers Paid，也可以在 MailCast 设置中选择 Cloudflare Email Sending。先启用并验证发送域名：

```bash
pnpm exec wrangler email sending enable example.com
pnpm exec wrangler email sending dns get example.com
pnpm exec wrangler email sending list example.com
```

然后把 binding 加入 `wrangler.toml`：

```toml
[[send_email]]
name = "EMAIL"
```

不要配置 `allowed_destination_addresses`，否则只能发送到列出的目标。部署完成后，在 MailCast“设置 → 邮件发送”中显式选择 Cloudflare。

提交配置后由 Workers Builds 自动部署，或在本地执行：

```bash
pnpm run deploy:dry-run
pnpm run deploy
```

MailCast 不会在 Resend 和 Cloudflare 之间自动故障切换，避免供应商已经接收请求但响应超时时产生重复邮件。

## 从旧版本升级

本版本将默认发送服务改为 Resend。旧数据库中没有 `email_provider` 设置时也会选择 Resend，已有的 `EMAIL` binding 不会自动兜底。升级前请先准备 Resend 域名和 API Key；升级后登录设置页保存，或显式改选 Cloudflare Email Sending，再用“发送测试邮件”确认可以发出。

`pnpm run deploy` 和 Workers Builds 会自动应用新的 migrations。`0002` 会把已有规则的前缀统一改为小写：此前含大写字母的前缀（如 `GitHub`）从未生效，升级后会开始匹配对应地址的邮件。

`0006` 为三类规则加了唯一索引，建索引前会删除完全重复的规则（同一前缀指向同一目标的多条记录只保留最早一条），其余改动只新增列和索引，旧版本代码可以直接在新表结构上运行。升级前可以先检查是否有会被删除的重复规则，并记下 D1 Time Travel 书签以便恢复：

```bash
wrangler d1 execute <数据库名> --remote --command "SELECT prefix, destination_id, COUNT(*) FROM forward_rules GROUP BY 1, 2 HAVING COUNT(*) > 1"
wrangler d1 time-travel info <数据库名>
```

`0007` 为 MCP 增加 OAuth 2.1 授权和可再次复制的 Token：新建 `oauth_clients`、`oauth_codes`、`oauth_tokens` 三张表，并给 `agent_tokens` 加了几列，只新增不改动旧数据。升级步骤：

1. 生成一个独立的随机密钥并设为 Secret（不要复用 `ADMIN_PASSWORD`，也不要写进配置文件或 Git）：

   ```bash
   openssl rand -base64 32 | wrangler secret put TOKEN_VAULT_KEY
   ```

   用本地配置部署时加上 `-c wrangler.<实例>.toml`，或在 Cloudflare 网页的 **Settings → Variables and Secrets** 添加类型为 **Secret** 的 `TOKEN_VAULT_KEY`。这一步可以晚于部署：没配置时复制功能停用，其他功能不受影响。
2. 用本地配置部署的实例，在 `assets.run_worker_first` 中补上 `"/.well-known/openid-configuration"`（见上方“用本地配置部署已有实例”）。
3. 部署。升级前创建的 Token 只保存了哈希，无法再次复制，列表里会提示，可以按相同权限「生成可复制的新 Token」。原 Token 不会被自动吊销，确认客户端换好后再手动吊销。

同一版本开始，`wrangler.toml` 带有每 15 分钟一次的 Cron Trigger。用本地配置部署的实例需要自行补上 `[triggers]`，见上方“用本地配置部署已有实例”。

## 安全防护、防环与定时维护

### 登录防护与会话管理

- 管理端登录失败按客户端 IP 限流（15 分钟内 5 次），并有全局突发熔断（5 分钟内 50 次）。超限返回 `429 Too Many Requests` 和 `Retry-After`。
- 「设置 → 管理密码与登录会话」显示当前有效会话数，可一键注销除当前浏览器外的所有会话。
- Resend API Key 和 AI API Key 保存后不会回显，页面只显示尾号。

### MCP 的 OAuth 授权与 Token 复制

ChatGPT 等云端连接器不能填写固定 API Key，改用 OAuth 2.1 连接 `/mcp`：

1. 在连接器里填服务器地址 `https://<控制台域名>/mcp`，认证方式选 OAuth，Client ID / Secret 留空。
2. 连接器读取 `/.well-known/oauth-protected-resource/mcp` 和 `/.well-known/oauth-authorization-server`，再通过动态注册（DCR，`/api/oauth/register`）登记自己。ChatGPT 每个连接只注册一次，之后一直复用这个客户端。MailCast 不声明支持 Client ID Metadata Document（CIMD）：ChatGPT 在两者都支持时优先用 CIMD，而它的元数据文档拒绝来自 Worker 的请求，声明了反而连不上。
3. 浏览器跳到 MailCast 控制台的授权页。未登录时先登录，再确认应用名称、回调域名，以及允许访问的前缀、权限和发信白名单。只授权你自己刚发起的连接。
4. 批准后连接器拿到 1 小时有效的 Access Token 和 30 天、每次刷新都轮换的 Refresh Token。

安全约束：

- 只支持授权码 + PKCE（S256），授权码 5 分钟内一次有效；重复使用已换过 Token 的授权码会吊销整个授权。
- Refresh Token 每次刷新都轮换。
  - 刷新响应丢失（超时、断线）时，客户端在 60 秒内用旧 Refresh Token 重试，最多 2 次，会拿到新的一对 Token，丢失的那一对随即失效。同一个授权始终只有一条有效的 Refresh 链。
  - 以下三种情况视为泄露，吊销整个授权：超过 60 秒再用旧 Refresh Token；新的 Refresh Token 已经用过之后再用旧的；被重试作废的 Refresh Token 又被人拿来用。
- 换取授权码和刷新 Token 都在一个 D1 事务里完成。中途失败时什么都不写，授权码或 Refresh Token 仍可重试。
- 并发请求只有一个能写入：
  - 同一个授权码被并发兑换时，第二个请求按重放处理，整个授权被吊销，先成功的那次拿到的 Token 也随之失效，客户端需要重新授权。这是 OAuth 对授权码重放的标准做法。
  - 同一个 Refresh Token 被并发刷新时，后到的请求返回 `invalid_grant`，不吊销授权，先成功的那一对继续有效。不让后到的请求也成功，是为了避免同时存在两条 Refresh 链。
- 在 Token 列表里「断开」某个 OAuth 授权时，该客户端已批准但还没兑换的授权码一并作废。
- 同一客户端重新授权（例如在 ChatGPT 里重新连接）会替换它之前的授权，授权页会提示将被替换的数量。固定 Token 和其他客户端的授权不受影响。
- 动态注册按来源网络限流（IPv4 单个地址、IPv6 按 /64，每小时 20 次）。计数存在 D1 里，多个 Worker 实例共享；判断和写入在同一个事务里，并发注册也无法绕过。注册客户端总数上限 2000，超出时淘汰最久未使用、且没有有效授权的客户端；仍在使用的客户端不会被淘汰。
- Redirect URI 精确匹配；仅 `http://127.0.0.1`、`http://[::1]`、`http://localhost` 这类本机回调忽略端口（RFC 8252）。
- 客户端名称由客户端自行注册，授权页会标注「名称未经验证」，请以回调域名为准。授权页不能用 Esc 或点击空白处关闭，只能明确选择「拒绝」或「授权」。
- Access Token 绑定到本实例的 `/mcp`（RFC 8707 resource），换域名或换实例无法使用；权限只能等于或少于管理员批准的范围。
- 无效的授权请求只显示错误页，不会跳回客户端，避免开放重定向；授权页的批准接口需要管理员会话且拒绝跨站请求。
- 授权以「OAuth」标记出现在 Token 列表，额度、审计和「吊销全部」与普通 Token 一致，点「断开」立即失效。

固定 Token 仍然可用，并且可以随时再次复制：创建时用 AES-256-GCM 加密保存一份，密钥来自独立的 `TOKEN_VAULT_KEY` Secret（32 字节以上的随机值，base64 或 hex 编码，`openssl rand -base64 32` 生成）。不从 `ADMIN_PASSWORD` 派生：密码熵低，D1 数据一旦泄露就能离线爆破；而且改密码会让所有可复制的 Token 失效。只拿到 D1 数据（导出、备份）无法解密。每次复制都会写入审计日志，日志里不含 Token 本身。

`TOKEN_VAULT_KEY` 的状态显示在「Agent 接入」的 Token 卡片上：

| 状态 | 表现 |
| --- | --- |
| 已配置且有效 | 新建的 Token 可以随时复制 |
| 未配置 | 新建的 Token 只显示一次、只保存哈希；已有 Token 的复制按钮隐藏。所有 Token 照常可用 |
| 格式无效（不足 32 字节，或与 `ADMIN_PASSWORD` 相同） | 同“未配置” |

`TOKEN_VAULT_KEY` 故意不写进 `wrangler.toml` 的 `[secrets] required`：列进去后，没配置这个 Secret 的实例 `wrangler deploy` 会直接失败，与“可选、缺失时停用复制”的设计冲突。线上 Worker 会照常拿到用 `wrangler secret put` 或网页设置的 Secret，不受这个列表限制；但本地 `wrangler dev` 只从 `.dev.vars` 读取列表里的键，所以本地想测试复制，需要用一份只在本地使用、在 `required` 里加上 `TOKEN_VAULT_KEY` 的配置（`wrangler.*.toml` 已被 Git 忽略）。

更换 `TOKEN_VAULT_KEY` 后，用旧密钥加密的 Token 无法再复制，但仍然可以正常认证；列表会提示，可以按相同权限「生成可复制的新 Token」，再手动吊销旧 Token。改 `ADMIN_PASSWORD` 不影响复制。

### 控制台安全头

`public/_headers` 为控制台设置严格的 Content-Security-Policy、`X-Frame-Options: DENY` 和 `Referrer-Policy: no-referrer`。CSP 只放行两处外部来源：自定义域名上 Cloudflare 自动注入的 Web Analytics 脚本（`static.cloudflareinsights.com`）及其上报地址（`cloudflareinsights.com`）。修改 `public/index.html` 中的内联主题脚本后，需要同步更新 CSP 中对应的 `sha256-` 哈希，否则主题初始化会被拦截。

### 防循环转发、子地址与附件

- **防循环**：MailCast 转发出去的邮件带有 `X-MailCast-Forwarded: 1` 和 `Auto-Submitted: auto-forwarded`。收到带该标记、且发件人属于本实例发信身份或收件域名的邮件时，只存档，不再转发或推送。只看标记不看发件人，会让外部邮件伪造该头来屏蔽通知，所以两者都要满足。
- **退信与自动回复**：退信、`Auto-Submitted: auto-replied` 等自动邮件不会触发邮件转发规则，避免退信风暴；Telegram 和 Bark 通知照常发送。
- **本域目标**：在「设置 → 收件路由与保留策略」中填写了收件主域名后，该域名下的地址不能添加为邮件转发目标。
- **`+` 子地址**：发往 `github+actions@example.com` 的邮件优先匹配 `github+actions` 规则，没有时回退到 `github`。
- **附件**：通过 Resend 自动转发时，原邮件附件总大小不超过 8 MB 会随信转发；超出或通道不支持附件时，转发正文顶部会注明未包含的附件数。阅读页显示附件清单，并把小型 `cid:` 内嵌图转为 `data:` URI 内联显示。

### 入库失败兜底

邮件写入 D1 失败时（例如单行过大或数据库已满），Worker 先尝试只写精简元数据。仍然失败时：

- 配置了可选变量 `FALLBACK_EMAIL_ADDRESS`，把原邮件转发到该地址。
- 没有配置，返回临时失败，让发件方邮件服务器稍后重试，不会静默丢信。

### 定时维护（Cron）

每 15 分钟运行一次：

- 清理过期登录会话，删除 90 天前的审计日志，以及过期的 OAuth 授权码、Token 和 90 天未使用且没有有效授权的动态注册客户端。
- 按「设置 → 收件路由与保留策略」中的保留时长删除过期邮件（默认永久保留，不删除）。
- 对首次投递临时失败的自动规则退避重试，最多共 3 次。
- 分批回填旧邮件的信头 `From` 地址。

## 自定义控制台域名

基础部署稳定后，可以加入自己的 Custom Domain：

```toml
routes = [
  { pattern = "mail.example.com", custom_domain = true },
]
```

重新部署前确认该主机名没有需要保留的 CNAME 或其他 Worker route。

## 验收

```bash
pnpm typecheck
pnpm test
pnpm exec wrangler deploy --dry-run
curl -I https://YOUR_WORKER.YOUR_SUBDOMAIN.workers.dev
```

再投递一封受控测试邮件，确认：

- 收件箱能查看 HTML、纯文本和 Raw。
- Telegram、Bark 或邮件转发状态符合配置。
- 管理密码、Bot Token 和 API Key 未出现在代码、日志或 Git 历史中。

## 参考

- [Deploy to Cloudflare buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
- [Email Routing](https://developers.cloudflare.com/email-service/get-started/route-emails/)
- [Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
- [Resend Send Email API](https://resend.com/docs/api-reference/emails/send-email)
- [Resend Pricing](https://resend.com/pricing)
- [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)
