import {
  AuthorizationError,
  authorizationErrorRedirect,
  type AuthRequest,
  type ClientInfo,
} from '@cloudflare/workers-oauth-provider';
import { Hono } from 'hono';
import { requestIp, safeRecordAuditLog } from '../audit';
import { createPendingOAuthGrant, parseCreateAgentTokenInput } from '../auth/agent-token';
import { authorizationServer, CONSENT_PATH, mcpResource, OAUTH_SCOPES, OAUTH_USER_ID } from '../oauth';
import { getMcpSettings } from '../settings';
import type { AgentScope, Env } from '../types';

// Backs the console's consent page. Mounted behind the admin session and the
// /api/* same-origin check, so only a signed-in administrator can approve.
type ConsentBindings = {
  Bindings: Env;
  Variables: {
    policy: unknown;
    request: AuthRequest;
    client: ClientInfo;
    redirectHost: string;
    requestedScopes: AgentScope[];
  };
};
const KV_KEY_WRITE_INTERVAL_MS = 1100;

export const oauthConsentRoutes = new Hono<ConsentBindings>();

// Every action re-validates the original authorization query, so the page
// cannot be used to approve anything the client did not ask for.
oauthConsentRoutes.use('*', async (c, next) => {
  const body = await c.req.json<{ query?: unknown; policy?: unknown }>().catch(() => null);
  const url = new URL(CONSENT_PATH, c.req.url);
  url.search = typeof body?.query === 'string' ? body.query : '';
  try {
    const api = authorizationServer(c.req.url, c.env).getOAuthApi(c.env);
    const request = await api.parseAuthRequest(new Request(url));
    // The library requires PKCE only from public clients; OAuth 2.1 requires it from all.
    if (!request.codeChallenge) {
      return c.json({ error: '授权请求缺少 PKCE（code_challenge）' }, 400);
    }
    const client = await api.lookupClient(request.clientId);
    if (!client) return c.json({ error: '未知的 OAuth 客户端' }, 400);
    // Scopes this server does not know (such as offline_access) are ignored.
    const requestedScopes = request.scope.length > 0
      ? OAUTH_SCOPES.filter((scope) => request.scope.includes(scope))
      : OAUTH_SCOPES;
    if (requestedScopes.length === 0) return c.json({ error: '客户端请求的权限均不受支持' }, 400);
    c.set('policy', body?.policy);
    c.set('request', request);
    c.set('requestedScopes', requestedScopes);
    c.set('client', client);
    c.set('redirectHost', new URL(request.redirectUri).host);
  } catch (error) {
    if (!(error instanceof AuthorizationError)) throw error;
    // Shown in the console, never redirected: the request is not trusted yet.
    return c.json({ error: error.description }, 400);
  }
  await next();
});

oauthConsentRoutes.post('/preview', async (c) => {
  const request = c.get('request');
  return c.json({
    client: {
      client_name: c.get('client').clientName ?? '',
      // Names are self-reported. The redirect host is where the code really goes.
      redirect_host: c.get('redirectHost'),
    },
    requested_scopes: c.get('requestedScopes'),
    scopes_requested: request.scope.length > 0,
    resource: mcpResource(c.req.url),
    mcp_enabled: (await getMcpSettings(c.env.DB)).enabled,
  });
});

oauthConsentRoutes.post('/approve', async (c) => {
  const parsed = parseCreateAgentTokenInput(c.get('policy'));
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const policy = parsed.data;
  const request = c.get('request');
  // The administrator may grant less than the client asked for, never more.
  if (policy.scopes.some((scope) => !c.get('requestedScopes').includes(scope))) {
    return c.json({ error: '授予的权限不能超出客户端请求的范围' }, 400);
  }

  const grant = await createPendingOAuthGrant(c.env.DB, policy, request.clientId);
  const { redirectTo } = await authorizationServer(c.req.url, c.env).getOAuthApi(c.env).completeAuthorization({
    request,
    userId: OAUTH_USER_ID,
    scope: policy.scopes,
    metadata: null,
    props: { grant },
    // D1 replaces the client's earlier grant, and only once this one is redeemed.
    revokeExistingGrants: false,
  });
  // KV accepts one write per second for a key, and redeeming the code writes the
  // same key again. A client may do that right after the redirect.
  await scheduler.wait(KV_KEY_WRITE_INTERVAL_MS);
  await safeRecordAuditLog(c.env.DB, {
    category: 'auth',
    action: 'auth.oauth.approve',
    status: 'success',
    actor: 'admin',
    targetType: 'oauth_client',
    targetId: request.clientId,
    summary: `已授权 OAuth 客户端「${policy.name}」访问 MCP`,
    details: {
      redirect_host: c.get('redirectHost'),
      scopes: policy.scopes,
      prefixes: policy.prefixes,
      recipient_policy: policy.recipientPolicy,
      expires_in_days: policy.expiresInDays,
    },
    ipAddress: requestIp(c.req.raw),
  });
  return c.json({ redirect_to: redirectTo });
});

oauthConsentRoutes.post('/deny', (c) => c.json({
  redirect_to: authorizationErrorRedirect(c.get('request'), 'access_denied', 'The administrator denied the request'),
}));
