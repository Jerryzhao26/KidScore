import express from "express";
import path from "path";
import crypto from "crypto";
import { createServer as createViteServer } from "vite";

type ParentAuthConfig = {
  scheme: "pbkdf2-sha256";
  salt: string;
  hash: string;
  iterations: number;
  passwordVersion: string;
  updatedAt: string;
};

const AUTH_COOKIE = "kidscore_parent_session";
const AUTH_TTL_SECONDS = 30 * 24 * 60 * 60;

function githubHeaders(token: string): Record<string, string> {
  return {
    "Authorization": `Bearer ${token.trim()}`,
    "Accept": "application/vnd.github+json",
    "Content-Type": "application/json",
    "Cache-Control": "no-cache",
    "User-Agent": "KidsGoldSync-App",
  };
}

async function readGistPayload(token: string, gistId: string): Promise<any> {
  const response = await fetch(`https://api.github.com/gists/${gistId.trim()}?t=${Date.now()}`, {
    headers: githubHeaders(token),
  });
  if (!response.ok) throw new Error(`Gist read failed (${response.status})`);
  const gist = await response.json() as { files: Record<string, { filename: string; content?: string; raw_url?: string; truncated?: boolean }> };
  const file = gist.files["kids_gold_space.json"] || Object.values(gist.files).find(item => item.filename.endsWith(".json"));
  if (!file) throw new Error("Gist JSON file missing");
  let content = file.content;
  if ((!content || file.truncated) && file.raw_url) {
    const raw = await fetch(`${file.raw_url}${file.raw_url.includes("?") ? "&" : "?"}t=${Date.now()}`, { headers: githubHeaders(token) });
    if (!raw.ok) throw new Error(`Gist raw read failed (${raw.status})`);
    content = await raw.text();
  }
  if (!content) throw new Error("Gist content missing");
  return JSON.parse(content);
}

function verifyPassword(password: string, auth: ParentAuthConfig): boolean {
  if (auth.scheme !== "pbkdf2-sha256" || auth.iterations < 100_000) return false;
  const expected = Buffer.from(auth.hash, "base64");
  const actual = crypto.pbkdf2Sync(password, Buffer.from(auth.salt, "base64"), auth.iterations, expected.length, "sha256");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function sessionSecret(): string | null {
  const value = process.env.AUTH_SESSION_SECRET?.trim();
  return value && value.length >= 32 ? value : null;
}

function signSession(payload: object, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function parseCookies(header = ""): Record<string, string> {
  return Object.fromEntries(header.split(";").map(part => part.trim().split("=")).filter(parts => parts.length === 2));
}

function readSession(req: express.Request, secret: string): { gistId: string; passwordVersion: string; expiresAt: number } | null {
  const value = parseCookies(req.headers.cookie)[AUTH_COOKIE];
  if (!value) return null;
  const [encoded, signature] = value.split(".");
  if (!encoded || !signature) return null;
  const expected = crypto.createHmac("sha256", secret).update(encoded).digest();
  const actual = Buffer.from(signature, "base64url");
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const session = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    return session.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}

function setSessionCookie(res: express.Response, value: string, maxAge = AUTH_TTL_SECONDS): void {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${AUTH_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`);
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json({ limit: "15mb" }));

  const failedAuth = new Map<string, { count: number; resetAt: number }>();

  app.get("/api/auth/capabilities", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    return res.json({ kidScoreParentAuth: Boolean(sessionSecret()) });
  });

  app.post("/api/auth/verify", async (req, res) => {
    const secret = sessionSecret();
    if (!secret) return res.status(503).json({ error: "服务端会话尚未配置" });
    const { token, gistId, password } = req.body || {};
    if (typeof token !== "string" || typeof gistId !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "认证参数不完整" });
    }
    const rateKey = `${req.ip}:${gistId.trim()}`;
    const rate = failedAuth.get(rateKey);
    if (rate && rate.resetAt > Date.now() && rate.count >= 8) return res.status(429).json({ error: "尝试次数过多，请稍后再试" });
    try {
      const payload = await readGistPayload(token, gistId);
      const auth = payload.parentAuth as ParentAuthConfig | undefined;
      if (!auth || !verifyPassword(password, auth)) {
        const activeCount = rate && rate.resetAt > Date.now() ? rate.count : 0;
        failedAuth.set(rateKey, { count: activeCount + 1, resetAt: Date.now() + 15 * 60 * 1000 });
        return res.status(401).json({ error: "密码不正确" });
      }
      failedAuth.delete(rateKey);
      const session = signSession({ gistId: gistId.trim(), passwordVersion: auth.passwordVersion, expiresAt: Date.now() + AUTH_TTL_SECONDS * 1000 }, secret);
      setSessionCookie(res, session);
      return res.json({ success: true, passwordVersion: auth.passwordVersion });
    } catch {
      return res.status(502).json({ error: "暂时无法读取云端认证数据" });
    }
  });

  app.post("/api/auth/status", async (req, res) => {
    const secret = sessionSecret();
    if (!secret) return res.status(503).json({ error: "服务端会话尚未配置" });
    const { token, gistId } = req.body || {};
    const session = readSession(req, secret);
    if (!session || typeof token !== "string" || typeof gistId !== "string" || session.gistId !== gistId.trim()) {
      return res.status(401).json({ authenticated: false });
    }
    try {
      const payload = await readGistPayload(token, gistId);
      const currentVersion = payload.parentAuth?.passwordVersion;
      if (!currentVersion || session.passwordVersion !== currentVersion) {
        setSessionCookie(res, "", 0);
        return res.status(401).json({ authenticated: false });
      }
      return res.json({ authenticated: true, passwordVersion: currentVersion });
    } catch {
      return res.status(502).json({ error: "暂时无法确认登录状态" });
    }
  });

  app.post("/api/auth/logout", (_req, res) => {
    setSessionCookie(res, "", 0);
    return res.json({ success: true });
  });

  // GitHub Gist API proxy endpoint
  app.post("/api/sync/github", async (req, res) => {
    const { action, token, gistId, payload } = req.body;
    if (!token) {
      return res.status(400).json({ error: "未检测到 GitHub Token" });
    }

    const cleanToken = token.trim();
    const headers = githubHeaders(cleanToken);

    try {
      if (action === "test") {
        const response = await fetch(`https://api.github.com/user?t=${Date.now()}`, { headers });
        if (!response.ok) {
          if (response.status === 401) {
            return res.status(401).json({ error: "Token 密钥无效或已过期 (401)！请检查 Token 字符串是否复制完整。" });
          }
          return res.status(response.status).json({ error: `连接 GitHub 账户失败 (状态码 ${response.status})` });
        }
        const data = await response.json() as { login: string };

        // Also test Gist read/write permission
        const gistTestRes = await fetch(`https://api.github.com/gists?per_page=1&t=${Date.now()}`, { headers });
        if (!gistTestRes.ok) {
          if (gistTestRes.status === 403 || gistTestRes.status === 401) {
            return res.status(403).json({
              error: `已识别用户 [${data.login}]，但 Token 缺少 gist 权限 (403)！请重新申请 Token 并确保勾选 gist 权限。`
            });
          }
        }

        return res.json({ success: true, login: data.login });
      }

      if (action === "createGist") {
        const response = await fetch("https://api.github.com/gists", {
          method: "POST",
          headers,
          body: JSON.stringify({
            description: "✨ 儿童金币积分星球 - 云同步数据存档",
            public: false,
            files: {
              "kids_gold_space.json": {
                content: JSON.stringify(payload, null, 2),
              },
            },
          }),
        });
        if (!response.ok) {
          const text = await response.text();
          if (response.status === 403 || response.status === 401) {
            return res.status(response.status).json({
              error: "创建 Gist 失败 (403/401)：当前 Token 缺少 gist 权限！请去 GitHub 重新生成包含 gist 权限的 Token。"
            });
          }
          return res.status(response.status).json({ error: `创建 Gist 失败 (状态码 ${response.status}): ${text}` });
        }
        const data = await response.json() as { id: string };
        return res.json({ success: true, id: data.id });
      }

      if (action === "updateGist") {
        const cleanGistId = (gistId || "").trim();
        if (!cleanGistId) {
          return res.status(400).json({ error: "未指定有效 Gist ID" });
        }
        const response = await fetch(`https://api.github.com/gists/${cleanGistId}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({
            files: {
              "kids_gold_space.json": {
                content: JSON.stringify(payload, null, 2),
              },
            },
          }),
        });
        if (!response.ok) {
          if (response.status === 404) {
            return res.status(404).json({ error: `找不到 Gist ID [${cleanGistId}] (404)！可能该 Gist 已被删除或 ID 填写错误。您可以点击“在云端自动建新 Gist”重新生成。` });
          }
          if (response.status === 403 || response.status === 401) {
            return res.status(response.status).json({ error: "更新 Gist 失败 (403)：当前 Token 无权修改该 Gist 或缺少 gist 权限！" });
          }
          return res.status(response.status).json({ error: `更新云端 (Gist) 失败: 状态码 ${response.status}` });
        }
        return res.json({ success: true });
      }

      if (action === "getGist") {
        const cleanGistId = (gistId || "").trim();
        if (!cleanGistId) {
          return res.status(400).json({ error: "未指定有效 Gist ID" });
        }
        const response = await fetch(`https://api.github.com/gists/${cleanGistId}?t=${Date.now()}`, { headers });
        if (response.status === 404) {
          return res.status(404).json({ error: `找不到 Gist ID [${cleanGistId}] (404)！可能 ID 填写错误或在 GitHub 上已被删除。` });
        }
        if (!response.ok) {
          if (response.status === 403 || response.status === 401) {
            return res.status(response.status).json({ error: "读取 Gist 失败 (403/401)：当前 Token 密钥无效或缺少 gist 读取权限！" });
          }
          return res.status(response.status).json({ error: `获取云端 (Gist) 失败: 状态码 ${response.status}` });
        }
        const data = await response.json() as { files: Record<string, { filename: string; truncated: boolean; raw_url: string; content: string }> };
        const file = data.files["kids_gold_space.json"] || Object.values(data.files).find((f: any) => f.filename.endsWith(".json"));
        if (!file) {
          return res.status(400).json({ error: "Gist 中未找到 kids_gold_space.json 或任何 JSON 配置文件" });
        }

        let content = file.content;
        if ((file.truncated || !content) && file.raw_url) {
          const rawUrl = file.raw_url.includes("?") ? `${file.raw_url}&t=${Date.now()}` : `${file.raw_url}?t=${Date.now()}`;
          const rawRes = await fetch(rawUrl, { headers });
          if (rawRes.ok) {
            content = await rawRes.text();
          } else {
            const fallbackRes = await fetch(rawUrl, { headers: { "Cache-Control": "no-cache" } });
            if (fallbackRes.ok) {
              content = await fallbackRes.text();
            } else {
              return res.status(500).json({ error: "无法从 Gist Raw URL 拉取完整数据" });
            }
          }
        }
        return res.json({ success: true, payload: JSON.parse(content) });
      }

      return res.status(400).json({ error: `未知指令: ${action}` });
    } catch (e: any) {
      console.error("Express GitHub proxy error:", e);
      return res.status(500).json({ error: `网络中转请求 GitHub 失败提示: ${e.message || e}` });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on port ${PORT}`);
  });
}

startServer();
