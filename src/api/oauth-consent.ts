import { Hono, type Context } from 'hono';
import { requestIp, safeRecordAuditLog } from '../audit';
import { parseCreateAgentTokenInput } from '../auth/agent-token';
import {
  authorizationResponseUrl,
  validateAuthorizationRequest,
  type AuthorizationRequest,
} from '../oauth/authorize';
import { touchClient } from '../oauth/clients';
import { OAUTH_SCOPES } from '../oauth/config';
import { issueAuthorizationCode } from '../oauth/tokens';
import { getMcpSettings } from '../settings';
import type { Env } from '../types';

// Console-side half of the authorization endpoint. Mounted behind the admin
// session middleware, so only a signed-in administrator can approve, and the
// /api/* same-origin check blocks cross-site posts.
export const oauthConsentRoutes = new Hono<{ Bindings: Env }>();

async function readRequest(c: Context<{ Bindings: Env }>) {
  const body = await c.req.json<{ query?: unknown; policy?: unknown }>().catch(() => null);
  const query = typeof body?.query === 'string' ? body.query.replace(/^\?/, '') : '';
  const validation = await validateAuthorizationRequest(c.env.DB, new URLSearchParams(query), c.req.url);
  return { body, validation };
}

// Every client is self-registered, so its name is unverified; the redirect
// host is the one fact the console can show that the client cannot fake,
// since the code is only ever delivered there.
function describeClient(request: AuthorizationRequest) {
  const { client } = request;
  return {
    client_id: client.clientId,
    client_name: client.clientName,
    client_uri: client.clientUri,
    redirect_uri: request.redirectUri,
    redirect_host: new URL(request.redirectUri).host,
  };
}

oauthConsentRoutes.post('/preview', async (c) => {
  const { validation } = await readRequest(c);
  if (!validation.ok) {
    return c.json({ error: validation.description, code: validation.error }, 400);
  }
  const { request } = validation;
  const [settings, existing] = await Promise.all([
    getMcpSettings(c.env.DB),
    c.env.DB.prepare(`
      SELECT COUNT(*) AS count FROM agent_tokens
      WHERE kind = 'oauth' AND oauth_client_id = ? AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
    `).bind(request.client.clientId, new Date().toISOString()).first<{ count: number }>(),
  ]);
  return c.json({
    client: describeClient(request),
    requested_scopes: request.requestedScopes.length > 0
      ? request.requestedScopes
      : [...OAUTH_SCOPES],
    scopes_requested: request.requestedScopes.length > 0,
    // Approving replaces these when the client exchanges its new code.
    existing_grants: existing?.count ?? 0,
    resource: request.resource,
    mcp_enabled: settings.enabled,
  });
});

oauthConsentRoutes.post('/approve', async (c) => {
  const { body, validation } = await readRequest(c);
  if (!validation.ok) {
    return c.json({ error: validation.description, code: validation.error }, 400);
  }
  const parsed = parseCreateAgentTokenInput(body?.policy);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);

  const { request } = validation;
  // The administrator may grant less than the client asked for, never more.
  if (request.requestedScopes.length > 0
    && parsed.data.scopes.some((scope) => !request.requestedScopes.includes(scope))) {
    return c.json({ error: '授予的权限不能超出客户端请求的范围' }, 400);
  }

  const code = await issueAuthorizationCode(c.env.DB, request, parsed.data);
  // An approved client is in use: keep it out of the idle-client pruning.
  await touchClient(c.env.DB, request.client.clientId, new Date().toISOString());
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.oauth.approve',
    status: 'success',
    actor: 'admin',
    targetType: 'oauth_client',
    targetId: request.client.clientId,
    summary: `已授权 OAuth 客户端「${parsed.data.name}」访问 MCP`,
    details: {
      client_id: request.client.clientId,
      redirect_host: new URL(request.redirectUri).host,
      scopes: parsed.data.scopes,
      prefixes: parsed.data.prefixes,
      recipient_policy: parsed.data.recipientPolicy,
      expires_in_days: parsed.data.expiresInDays,
    },
    ipAddress: requestIp(c.req.raw),
  });

  return c.json({
    redirect_to: authorizationResponseUrl(request.redirectUri, c.req.url, { code }, request.state),
  });
});

oauthConsentRoutes.post('/deny', async (c) => {
  const { validation } = await readRequest(c);
  if (!validation.ok) {
    return c.json({ error: validation.description, code: validation.error }, 400);
  }
  const { request } = validation;
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.oauth.deny',
    status: 'info',
    actor: 'admin',
    targetType: 'oauth_client',
    targetId: request.client.clientId,
    summary: '已拒绝 OAuth 客户端的授权请求',
    details: { client_id: request.client.clientId, redirect_host: new URL(request.redirectUri).host },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({
    redirect_to: authorizationResponseUrl(
      request.redirectUri,
      c.req.url,
      { error: 'access_denied', error_description: 'The administrator denied the request' },
      request.state,
    ),
  });
});
