import {
  OAuthAuthorizationServer,
  OAuthError,
  type ClientRegistrationCallbackResult,
} from '@cloudflare/workers-oauth-provider';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { requestIp } from './audit';
import {
  activateOAuthGrant,
  findOAuthPrincipal,
  isAgentTokenFormat,
  releaseOAuthGrant,
  verifyAgentToken,
} from './auth/agent-token';
import type { AgentPrincipal } from './auth/principal';
import type { AgentScope, Env } from './types';

// OAuth 2.1 for MCP connectors that cannot send a fixed Bearer Token (ChatGPT).
//
// @cloudflare/workers-oauth-provider implements the protocol: metadata, dynamic
// registration, PKCE, codes, token rotation and audience checks, stored in KV.
// KV is eventually consistent, so it never decides access on its own. Every
// grant is an agent_tokens row in D1, read on each request, which keeps
// permissions, expiry and revocation exactly as strict as for static tokens.

export const OAUTH_SCOPES: AgentScope[] = ['mail:read', 'mail:send'];
export const CONSENT_PATH = '/oauth/consent';
// The console has a single administrator, so all grants belong to one user.
export const OAUTH_USER_ID = 'admin';

const PRM_PATH = '/.well-known/oauth-protected-resource/mcp';
// The library uses parts of a token as KV keys, which are limited to 512 bytes.
const MAX_ACCESS_TOKEN_LENGTH = 256;
const REFRESH_IDLE_SECONDS = 30 * 24 * 60 * 60;
// Registration is public. The daily cap also protects the 1,000 KV writes per
// day of the free plan.
const REGISTRATIONS_PER_IP_HOUR = 10;
const REGISTRATIONS_PER_DAY = 100;

export interface OAuthGrantProps {
  grant: string;
}

export function mcpResource(requestUrl: string): string {
  return `${new URL(requestUrl).origin}/mcp`;
}

// Built per request because the issuer is whichever origin serves this
// instance: workers.dev or a custom domain, without extra configuration.
export function authorizationServer(
  requestUrl: string,
  env: Env,
  onActivated?: (grant: string) => void,
): OAuthAuthorizationServer<Env> {
  // Easy to miss in a per-instance config, so name the cause instead of a bare 500.
  if (!env.OAUTH_KV) {
    throw new HTTPException(503, {
      res: Response.json({ error: '未绑定 OAUTH_KV，OAuth 暂不可用。请补上部署配置后重新部署' }, { status: 503 }),
    });
  }
  return new OAuthAuthorizationServer<Env>({
    issuer: new URL(requestUrl).origin,
    resources: [mcpResource(requestUrl)],
    authorizeEndpoint: CONSENT_PATH,
    tokenEndpoint: '/api/oauth/token',
    clientRegistrationEndpoint: '/api/oauth/register',
    scopesSupported: OAUTH_SCOPES,
    refreshTokenIdleTTL: REFRESH_IDLE_SECONDS,
    // ChatGPT prefers client metadata documents when offered, but the host of
    // its document refuses requests from Workers. Dynamic registration works.
    clientIdMetadataDocumentEnabled: false,
    clientRegistrationCallback: ({ clientMetadata, request }) => admitRegistration(env.DB, clientMetadata, request),
    async tokenExchangeCallback({ grantType, clientId, props }) {
      const { grant } = props as OAuthGrantProps;
      const allowed = grantType === 'authorization_code'
        ? await activateOAuthGrant(env.DB, grant, clientId)
        : grantType === 'refresh_token' && await findOAuthPrincipal(env.DB, grant) !== null;
      if (!allowed) {
        throw new OAuthError('invalid_grant', { description: 'The grant was already used, revoked or has expired' });
      }
      if (grantType === 'authorization_code') onActivated?.(grant);
    },
  });
}

// One statement both checks the limits and records the attempt, so parallel
// requests cannot slip past them. The audit log doubles as the counter.
async function admitRegistration(
  db: D1Database,
  metadata: Record<string, unknown>,
  request: Request,
): Promise<ClientRegistrationCallbackResult | undefined> {
  const ip = requestIp(request);
  const now = Date.now();
  const name = typeof metadata.client_name === 'string' ? metadata.client_name.slice(0, 80) : '';
  const result = await db.prepare(`
    INSERT INTO audit_logs (category, action, status, actor, target_type, summary, ip_address, created_at)
    SELECT 'auth', 'auth.oauth.register', 'info', 'system', 'oauth_client', ?1, ?2, ?3
    WHERE (SELECT COUNT(*) FROM audit_logs
           WHERE category = 'auth' AND action = 'auth.oauth.register' AND created_at > ?4 AND ip_address = ?2) < ?5
      AND (SELECT COUNT(*) FROM audit_logs
           WHERE category = 'auth' AND action = 'auth.oauth.register' AND created_at > ?6) < ?7
  `).bind(
    `OAuth 客户端「${name || '未命名'}」请求注册（名称未经验证）`,
    ip,
    new Date(now).toISOString(),
    new Date(now - 60 * 60 * 1000).toISOString(),
    REGISTRATIONS_PER_IP_HOUR,
    new Date(now - 24 * 60 * 60 * 1000).toISOString(),
    REGISTRATIONS_PER_DAY,
  ).run();
  if (result.meta.changes) return undefined;
  return { code: 'temporarily_unavailable', description: 'Too many client registrations', status: 429 };
}

// Accepts both kinds of MCP credential: static mc_ tokens and OAuth access tokens.
export async function authenticateMcpRequest(request: Request, env: Env): Promise<AgentPrincipal | null> {
  const token = request.headers.get('Authorization')?.match(/^Bearer\s+(.+)$/i)?.[1].trim();
  if (!token || token.length > MAX_ACCESS_TOKEN_LENGTH) return null;
  if (isAgentTokenFormat(token)) return verifyAgentToken(env.DB, token);

  const access = await authorizationServer(request.url, env)
    .validateToken<OAuthGrantProps>(mcpResource(request.url), token, env);
  const principal = access && await findOAuthPrincipal(env.DB, access.props.grant);
  if (!principal) return null;
  // A client may refresh into a narrower token than its grant allows.
  return { ...principal, scopes: principal.scopes.filter((scope) => access.scope.includes(scope)) };
}

/** RFC 9728 challenge that lets a client discover how to authorize. */
export function mcpAuthChallenge(request: Request): string {
  const error = request.headers.has('Authorization') ? ', error="invalid_token"' : '';
  return `Bearer realm="mailcast-mcp", resource_metadata="${new URL(PRM_PATH, request.url)}"${error}`;
}

export const oauthRoutes = new Hono<{ Bindings: Env }>();

oauthRoutes.get(PRM_PATH, (c) => c.json({
  resource: mcpResource(c.req.url),
  authorization_servers: [new URL(c.req.url).origin],
  scopes_supported: OAUTH_SCOPES,
  bearer_methods_supported: ['header'],
}));

oauthRoutes.all('/api/oauth/token', async (c) => {
  let activated = '';
  let ok = false;
  try {
    const server = authorizationServer(c.req.url, c.env, (grant) => { activated = grant; });
    const response = await server.fetch(c.req.raw, c.env, c.executionCtx as ExecutionContext);
    ok = response.ok;
    return response;
  } finally {
    // The library writes KV after the D1 claim. If that fails, the client got no
    // token, so give the code back for its retry.
    if (activated && !ok) await releaseOAuthGrant(c.env.DB, activated);
  }
});

for (const path of ['/.well-known/oauth-authorization-server', '/api/oauth/register']) {
  oauthRoutes.all(path, (c) => authorizationServer(c.req.url, c.env).fetch(
    c.req.raw, c.env, c.executionCtx as ExecutionContext,
  ));
}
