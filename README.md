# KidScore

家庭积分、任务、兑换和审核应用，支持通过私密 GitHub Gist 在多台设备之间同步。

## 本地运行

要求 Node.js 20 或更高版本。

```bash
npm install
cp .env.example .env
npm run dev
```

生产构建前运行：

```bash
npm run lint
npm test
npm run build
```

## 家长密码与会话

- 家长密码不会写入源码、日志或 Gist。Gist 只保存随机 16 字节盐、PBKDF2-SHA-256 哈希、迭代次数和随机的 `passwordVersion`。
- Express 服务端可用且设置了 `AUTH_SESSION_SECRET` 时，密码由服务端验证，登录状态保存在签名的 `HttpOnly`、`SameSite=Strict` Cookie 中，有效期 30 天。
- 修改密码会生成新的盐、哈希和 `passwordVersion`。恢复服务端会话时会读取 Gist 并比较版本，因此其他设备上的旧会话会失效。
- “锁定并退出后台”会删除浏览器会话并清除服务端 Cookie。仅返回儿童大厅不会退出。
- 服务端对连续错误密码做了每 IP/Gist 15 分钟窗口内 8 次的限制。

### 纯静态部署的安全边界

GitHub Pages、纯 Vite 静态托管等环境没有可信服务端。此时应用会在浏览器中使用 Web Crypto 校验同一个带盐哈希，并把持久登录标记保存在 `localStorage`。它可以防止普通使用者误入后台，但不能抵抗能修改浏览器存储、能读取 Gist/PAT、或能离线暴力猜测弱密码的攻击者。PAT 本身也仍由现有架构保存在浏览器中。

需要较强安全性时，必须运行 `server.ts`、使用 HTTPS、设置独立且至少 32 个字符的 `AUTH_SESSION_SECRET`，并限制 Gist PAT 权限。更高安全等级应把 Gist/PAT 移出浏览器，改用服务端数据库和账号体系。

## 从旧本地 PIN 迁移

1. 先在保存旧 PIN 的原设备上连接原 Gist。
2. 第一次进入家长后台时输入旧 PIN。应用只在本机内存中读取它并计算哈希；上传到 Gist 的只有盐和哈希。
3. 写入成功后，本机旧的明文 `kids-coins-parent-pin` 会被删除。
4. 没有旧 PIN 的新设备若遇到尚无 `parentAuth` 的既有 Gist，只能继续使用儿童功能，不能抢先设置家长密码。
5. 新建 Gist 时必须先设置统一家长密码，因此不会产生没有认证信息的新空间。

旧的短 PIN 可以原样迁移以免锁住原设备，但建议迁移后立即改成至少 8 位且不易猜测的新密码。

迁移和密码变更只更新 Gist 中的认证字段；积分、任务、扣分规则、奖励、审核申请和交易记录会原样保留。普通同步在推送前会重新读取远端认证版本，避免旧设备把新密码覆盖回去。

## 部署

1. 在托管平台配置 `NODE_ENV=production`。
2. 生成至少 32 个随机字符并保存为 `AUTH_SESSION_SECRET`。不要提交 `.env`。
3. 运行 `npm run build`，再以 `npm start` 启动。
4. 使用 HTTPS，并确认 `/api/auth/status` 和 `/api/sync/github` 与前端同源。
5. 在第一台旧设备完成 PIN 迁移；随后在第二台设备连接同一 Gist，用相同密码验证跨设备登录。

`GEMINI_API_KEY` 保留自原项目配置，本次认证改动不依赖它。
