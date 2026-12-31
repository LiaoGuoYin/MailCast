import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { requestIp, safeRecordAuditLog } from '../audit';
import type { Env } from '../types';
import { validateAuthorizationRequest } from './authorize';
import {
  authenticateClient,
  isClientError,
  presentedClientCredentials,
  registerClient,
} from './clients';
import {
  CONSENT_PATH,
  authorizationServerMetadata,
  protectedResourceMetadata,
} from './config';
import {
  exchangeAuthorizationCode,
  refreshAccessToken,
  revokeToken,
  type GrantEvent,
} from './tokens';

type OAuthContext = Context<{ Bindings: Env }>;

// Machine-to-machine endpoints are called cross-origin by browser-based MCP
// clients (e.g. MCP Inspector), so they allow any origin. None of them use
// cookies or the console session, so CORS grants nothing extra.
const openCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'MCP-Protocol-Version'],
  maxAge: 86400,
});

function noStore(c: OAuthContext) {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
  c.header('X-Content-Type-Options', 'nosniff');
}

// ---- Discovery (/.well-known/*) ----

export const oauthWellKnownRoutes = new Hono<{ Bindings: Env }>();
oauthWellKnownRoutes.use('*', openCors);

const servePrm = (c: OAuthContext) => {
  c.header('Cache-Control', 'public, max-age=300');
  return c.json(protectedResourceMetadata(c.req.url));
};
oauthWellKnownRoutes.get('/oauth-protected-resource', servePrm);
oauthWellKnownRoutes.get('/oauth-protected-resource/mcp', servePrm);
oauthWellKnownRoutes.get('/oauth-authorization-server', (c) => {
  c.header('Cache-Control', 'public, max-age=300');
  return c.json(authorizationServerMetadata(c.req.url));
});
// ChatGPT may probe OpenID discovery too. This server is not an OpenID
// provider, and without this route the console's SPA fallback would answer
// with an HTML page and status 200, which a client may try to parse.
oauthWellKnownRoutes.get('/openid-configuration', (c) => {
  c.header('Cache-Control', 'public, max-age=300');
  return c.json({ error: 'not_found', error_description: 'This server is not an OpenID provider; see /.well-known/oauth-authorization-server' }, 404);
});

// ---- Authorization server endpoints (/api/oauth/*) ----

export const oauthRoutes = new Hono<{ Bindings: Env }>();

oauthRoutes.get('/authorize', async (c) => {
  noStore(c);
  const url = new URL(c.req.url);
  const result = await validateAuthorizationRequest(c.env.DB, url.searchParams, c.req.url);
  if (!result.ok) {
    return c.html(errorPage(result.error, result.description), 400, {
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
  }
  // The decision happens in the console SPA, which holds the admin session
  // (a bearer token in localStorage, so there is no ambient cookie to ride).
  // The query string is carried along verbatim and re-validated there.
  return c.redirect(`${CONSENT_PATH}${url.search}`, 302);
});

oauthRoutes.use('/register', openCors);
oauthRoutes.post('/register', async (c) => {
  noStore(c);
  const body = await c.req.json<unknown>().catch(() => null);
  const result = await registerClient(c.env.DB, body, requestIp(c.req.raw));
  if (!result.ok) {
    return c.json({ error: result.error.error, error_description: result.error.description }, result.status);
  }
  return c.json(result.response, 201);
});

oauthRoutes.use('/token', openCors);
oauthRoutes.post('/token', async (c) => {
  noStore(c);
  const form = await readForm(c);
  if (!form) return tokenError(c, 'invalid_request', 'Body must be application/x-www-form-urlencoded');

  const presented = presentedClientCredentials(c.req.header('Authorization'), form);
  if (isClientError(presented)) return tokenError(c, presented.error, presented.description, presented.error === 'invalid_client' ? 401 : 400);
  const client = await authenticateClient(c.env.DB, presented);
  if (isClientError(client)) return tokenError(c, 'invalid_client', client.description, 401, presented.method === 'basic');

  const grantType = form.get('grant_type');
  const result = grantType === 'authorization_code'
    ? await exchangeAuthorizationCode(c.env.DB, {
      code: form.get('code') ?? '',
      clientId: client.clientId,
      redirectUri: form.get('redirect_uri'),
      codeVerifier: form.get('code_verifier') ?? '',
      resource: form.get('resource'),
    })
    : grantType === 'refresh_token'
      ? await refreshAccessToken(c.env.DB, {
        refreshToken: form.get('refresh_token') ?? '',
        clientId: client.clientId,
        scope: form.get('scope'),
        resource: form.get('resource'),
      })
      : null;
  if (!result) return tokenError(c, 'unsupported_grant_type', 'Supported grant types: authorization_code, refresh_token');

  if (result.event) await auditGrantEvent(c, result.event);
  if (!result.ok) return tokenError(c, result.error.error, result.error.description);
  return c.json(result.tokens);
});

oauthRoutes.use('/revoke', openCors);
oauthRoutes.post('/revoke', async (c) => {
  noStore(c);
  const form = await readForm(c);
  if (!form) return tokenError(c, 'invalid_request', 'Body must be application/x-www-form-urlencoded');
  const presented = presentedClientCredentials(c.req.header('Authorization'), form);
  if (isClientError(presented)) return tokenError(c, presented.error, presented.description, presented.error === 'invalid_client' ? 401 : 400);
  const client = await authenticateClient(c.env.DB, presented);
  if (isClientError(client)) return tokenError(c, 'invalid_client', client.description, 401, presented.method === 'basic');

  const revoked = await revokeToken(c.env.DB, form.get('token') ?? '', client.clientId);
  if (revoked?.kind === 'refresh') {
    await safeRecordAuditLog(c.env.DB, {
      category: 'auth',
      action: 'auth.oauth.revoke',
      status: 'success',
      actor: 'agent',
      targetType: 'agent_token',
      targetId: revoked.grantId,
      summary: 'OAuth 客户端已断开连接，授权已吊销',
      details: { client_id: client.clientId },
      ipAddress: requestIp(c.req.raw),
    });
  }
  // RFC 7009 §2.2: respond 200 whether or not the token was valid.
  return c.body(null, 200);
});

async function readForm(c: OAuthContext): Promise<URLSearchParams | null> {
  const contentType = (c.req.header('Content-Type') ?? '').toLowerCase();
  const text = await c.req.text().catch(() => null);
  if (text === null) return null;
  if (contentType.includes('application/x-www-form-urlencoded')) return new URLSearchParams(text);
  // Some clients post JSON despite RFC 6749; accept flat string fields.
  if (contentType.includes('application/json')) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const form = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') form.set(key, value);
      }
      return form;
    } catch {
      return null;
    }
  }
  return null;
}

function tokenError(
  c: OAuthContext,
  error: string,
  description: string,
  status: 400 | 401 = 400,
  basicChallenge = false,
) {
  if (basicChallenge) c.header('WWW-Authenticate', 'Basic realm="mailcast-oauth"');
  return c.json({ error, error_description: description }, status);
}

async function auditGrantEvent(c: OAuthContext, event: GrantEvent): Promise<void> {
  // Refreshes happen hourly per client; only the security-relevant events are kept.
  if (event.kind === 'refreshed') return;
  const base = {
    category: 'auth' as const,
    actor: 'agent' as const,
    targetType: 'agent_token',
    targetId: event.grantId ?? '',
    details: { client_id: event.clientId },
    ipAddress: requestIp(c.req.raw),
  };
  if (event.kind === 'issued') {
    const replaced = event.replacedGrants ?? 0;
    await safeRecordAuditLog(c.env.DB, {
      ...base,
      action: 'auth.oauth.token_issue',
      status: 'success',
      summary: replaced > 0
        ? `OAuth 客户端已重新完成授权，凭据已签发，同一客户端的 ${replaced} 个旧授权已替换`
        : 'OAuth 客户端已完成授权，凭据已签发',
      details: { client_id: event.clientId, replaced_grants: replaced },
    });
    return;
  }
  if (event.kind === 'refresh_retry') {
    await safeRecordAuditLog(c.env.DB, {
      ...base,
      action: 'auth.oauth.refresh_retry',
      status: 'info',
      summary: 'OAuth 客户端在宽限期内重试了 Refresh Token（上次响应可能丢失），已重新签发凭据',
    });
    return;
  }
  const what = event.kind === 'code_reuse' ? '授权码' : 'Refresh Token';
  // The summary must match what happened: a burned code that issued nothing,
  // or a race inside the grace window, revokes nothing.
  await safeRecordAuditLog(c.env.DB, {
    ...base,
    action: `auth.oauth.${event.kind}`,
    status: 'failed',
    summary: event.revoked
      ? `检测到 OAuth ${what}被重复使用，已吊销对应授权`
      : `OAuth ${what}被重复使用，请求已拒绝（没有需要吊销的授权）`,
    details: { client_id: event.clientId, revoked: Boolean(event.revoked) },
  });
}

function errorPage(code: string, description: string): string {
  const escape = (value: string) => value.replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch
  ));
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>授权请求无效 · MailCast</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f7f4ef;color:#2b2620;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:440px;padding:28px;background:#fff;border-radius:14px;box-shadow:0 1px 3px rgba(0,0,0,.08)}h1{font-size:18px;margin:0 0 12px}
p{line-height:1.6;margin:8px 0}code{background:#f1ede6;padding:1px 6px;border-radius:4px;font-size:13px}</style></head>
<body><main><h1>授权请求无效</h1><p>${escape(description)}</p><p>错误代码：<code>${escape(code)}</code></p>
<p>请回到发起连接的应用重新尝试。如果问题持续，检查应用里填写的 MCP 服务器地址。</p></main></body></html>`;
}
