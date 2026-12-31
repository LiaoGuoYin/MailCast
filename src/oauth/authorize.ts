import type { AgentScope } from '../types';
import { isClientError, resolveClient, type OAuthClient } from './clients';
import { OAUTH_SCOPES, issuerFor, normalizeResource, resourceFor } from './config';
import { isPkceChallenge } from './crypto';

export interface AuthorizationRequest {
  client: OAuthClient;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource: string;
  // Scopes the client asked for, restricted to the ones this server knows.
  // Empty means the client did not ask, and the administrator picks.
  requestedScopes: AgentScope[];
}

export type AuthorizationValidation =
  | { ok: true; request: AuthorizationRequest }
  | { ok: false; error: string; description: string };

const MAX_STATE_LENGTH = 1024;

// Validates an authorization request. It runs three times per flow (the
// authorize redirect, the consent preview and the decision) because the
// console carries the original query string rather than server-side state.
//
// Errors are never redirected back to the client. With open registration
// anyone can register any https redirect URI, so redirecting on a malformed
// request would turn this server into an open redirector (RFC 9700 §4.11).
// The only redirects to a client follow an administrator's decision.
export async function validateAuthorizationRequest(
  db: D1Database,
  params: URLSearchParams,
  requestUrl: string,
): Promise<AuthorizationValidation> {
  for (const name of ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'resource', 'scope']) {
    if (params.getAll(name).length > 1) {
      return { ok: false, error: 'invalid_request', description: `参数 ${name} 重复` };
    }
  }

  const clientId = params.get('client_id') ?? '';
  const client = await resolveClient(db, clientId, requestUrl);
  if (isClientError(client)) {
    return { ok: false, error: client.error, description: `无法识别客户端：${client.description}` };
  }

  const rawRedirect = params.get('redirect_uri');
  let redirectUri: string;
  if (rawRedirect) {
    // Exact string match, as OAuth 2.1 requires; no prefix or wildcard matching.
    if (!client.redirectUris.includes(rawRedirect)) {
      return { ok: false, error: 'invalid_request', description: 'redirect_uri 未在客户端注册信息中' };
    }
    redirectUri = rawRedirect;
  } else if (client.redirectUris.length === 1) {
    redirectUri = client.redirectUris[0];
  } else {
    return { ok: false, error: 'invalid_request', description: '缺少 redirect_uri' };
  }

  if (params.get('response_type') !== 'code') {
    return { ok: false, error: 'unsupported_response_type', description: '只支持 response_type=code' };
  }

  const codeChallenge = params.get('code_challenge') ?? '';
  if (params.get('code_challenge_method') !== 'S256' || !isPkceChallenge(codeChallenge)) {
    return { ok: false, error: 'invalid_request', description: '必须使用 PKCE（code_challenge_method=S256）' };
  }

  const state = params.get('state') ?? '';
  if (state.length > MAX_STATE_LENGTH) {
    return { ok: false, error: 'invalid_request', description: 'state 过长' };
  }

  // RFC 8707: tokens are bound to the MCP endpoint of this origin. A client
  // asking for any other audience is refused rather than silently rebound.
  const expectedResource = resourceFor(requestUrl);
  const rawResource = params.get('resource');
  if (rawResource !== null && normalizeResource(rawResource) !== expectedResource) {
    return { ok: false, error: 'invalid_target', description: `resource 必须是 ${expectedResource}` };
  }

  const requestedScopes = parseScopes(params.get('scope'));

  return {
    ok: true,
    request: {
      client,
      redirectUri,
      state,
      codeChallenge,
      resource: expectedResource,
      requestedScopes,
    },
  };
}

// Unknown scopes (offline_access, openid, …) are ignored rather than
// rejected: refresh tokens are always issued and there is no identity layer,
// and rejecting them would break clients that add them by default.
export function parseScopes(raw: string | null): AgentScope[] {
  if (!raw) return [];
  const scopes: AgentScope[] = [];
  for (const item of raw.split(/\s+/)) {
    if ((OAUTH_SCOPES as readonly string[]).includes(item) && !scopes.includes(item as AgentScope)) {
      scopes.push(item as AgentScope);
    }
  }
  return scopes;
}

// RFC 9207: every authorization response carries the issuer, so a client
// talking to several servers can detect a mix-up attack.
export function authorizationResponseUrl(
  redirectUri: string,
  requestUrl: string,
  params: Record<string, string>,
  state: string,
): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (state) url.searchParams.set('state', state);
  url.searchParams.set('iss', issuerFor(requestUrl));
  return url.toString();
}
