import { Hono } from 'hono';
import { createMiddleware } from 'hono/factory';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  recordLoginFailure,
} from '../auth/rate-limit';
import {
  createAdminSession,
  deleteAdminSession,
  deleteOtherAdminSessions,
  verifyAdminSession,
} from '../auth/session';
import {
  authTokenProblem,
  verifyAdminPassword,
} from '../auth/token';
import { requestIp, safeRecordAuditLog } from '../audit';
import type { Env } from '../types';

export const authRoutes = new Hono<{ Bindings: Env }>();

export const authMiddleware = createMiddleware<{ Bindings: Env }>(async (c, next) => {
  const token = bearerToken(c.req.header('Authorization'));
  if (authTokenProblem(c.env.ADMIN_PASSWORD) || !token
    || !await verifyAdminSession(c.env.DB, token, c.env.ADMIN_PASSWORD)) {
    return c.json({ error: '登录状态已失效，请重新登录' }, 401);
  }

  await next();
});

authRoutes.post('/login', async (c) => {
  const configuredPassword = c.env.ADMIN_PASSWORD;
  if (authTokenProblem(configuredPassword)) {
    return c.json({
      error: '请在 Cloudflare 的 Variables and Secrets 中配置有效的 ADMIN_PASSWORD Secret（8–256 位，不含空白字符），保存并部署。',
      code: 'ADMIN_PASSWORD_NOT_CONFIGURED',
    }, 503);
  }

  const ip = requestIp(c.req.raw);
  const rateLimit = await checkLoginRateLimit(c.env.DB, ip);
  if (!rateLimit.allowed) {
    c.header('Retry-After', String(rateLimit.retryAfterSeconds));
    return c.json({
      error: `登录尝试过于频繁，请在 ${Math.ceil(rateLimit.retryAfterSeconds / 60)} 分钟后重试`,
      code: 'RATE_LIMITED',
    }, 429);
  }

  const body = await c.req.json<{ password?: unknown }>().catch(() => null);
  const password = body?.password;
  if (typeof password !== 'string' || authTokenProblem(password)) {
    // Reject malformed payloads before touching D1 so garbage traffic cannot burn write quota.
    recordLoginFailure(ip);
    return c.json({ error: '管理密码无效，请检查后重试' }, 401);
  }

  if (!await verifyAdminPassword(password, configuredPassword)) {
    recordLoginFailure(ip);
    await safeRecordAuditLog(c.env.DB, {
      category: 'auth', action: 'auth.login', status: 'failed', actor: 'admin',
      summary: '管理后台登录失败', ipAddress: ip,
    });
    return c.json({ error: '管理密码无效，请检查后重试' }, 401);
  }

  clearLoginFailures(ip);
  const session = await createAdminSession(c.env.DB, configuredPassword);
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth', action: 'auth.login', status: 'success', actor: 'admin',
    summary: '管理员登录成功', ipAddress: ip,
  });
  return c.json(session);
});

authRoutes.post('/logout', authMiddleware, async (c) => {
  const token = bearerToken(c.req.header('Authorization'));
  if (token) await deleteAdminSession(c.env.DB, token, c.env.ADMIN_PASSWORD);
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth', action: 'auth.logout', status: 'success', actor: 'admin',
    summary: '管理员退出登录', ipAddress: requestIp(c.req.raw),
  });
  return c.json({ success: true });
});

authRoutes.post('/logout-others', authMiddleware, async (c) => {
  const token = bearerToken(c.req.header('Authorization'));
  const revoked = await deleteOtherAdminSessions(c.env.DB, token, c.env.ADMIN_PASSWORD);
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth', action: 'auth.logout_others', status: 'success', actor: 'admin',
    summary: '管理员已注销其他设备登录会话',
    details: { revoked_count: revoked },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({ success: true, revoked_count: revoked });
});

function bearerToken(header: string | undefined): string {
  return header?.startsWith('Bearer ') ? header.slice(7) : '';
}
