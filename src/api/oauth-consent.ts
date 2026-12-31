import { Hono, type Context } from 'hono';
import { requestIp, safeRecordAuditLog } from '../audit';
import { parseCreateAgentTokenInput } from '../auth/agent-token';
import {
  authorizationResponseUrl,
  validateAuthorizationRequest,
  type AuthorizationRequest,
} from '../oauth/authorize';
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

function describeClient(request: AuthorizationRequest) {
  const { client } = request;
  return {
    client_id: client.clientId,
    // For metadata-document clients the host of the client_id URL is the
    // verified identity; the display name is whatever that host published.
    client_host: client.source === 'metadata' ? new URL(client.clientId).host : '',
    client_name: client.clientName,
    client_uri: client.clientUri,
    source: client.source,
    redirect_uri: request.redirectUri,
    redirect_host: new URL(request.redirectUri).host,
  };
}

oauthConsentRoutes.post('/preview', async (c) => {
  const { validation } = await readRequest(c);
  if (!validation.ok) {
    return c.json({ error: validation.description, code: validation.error }, 400);
  }
  const settings = await getMcpSettings(c.env.DB);
  return c.json({
    client: describeClient(validation.request),
    requested_scopes: validation.request.requestedScopes.length > 0
      ? validation.request.requestedScopes
      : [...OAUTH_SCOPES],
    resource: validation.request.resource,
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
