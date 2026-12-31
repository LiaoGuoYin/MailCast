import type { AgentScope } from '../types';

// The Worker is both the OAuth authorization server and the MCP resource
// server, so every URL derives from the origin the request arrived on. An
// instance reachable on two hostnames acts as two issuers, and tokens issued
// on one are rejected on the other by the audience check.

export const OAUTH_SCOPES: readonly AgentScope[] = ['mail:read', 'mail:send'];
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const AUTHORIZATION_CODE_TTL_SECONDS = 5 * 60;

export const MCP_PATH = '/mcp';
export const AUTHORIZE_PATH = '/api/oauth/authorize';
export const TOKEN_PATH = '/api/oauth/token';
export const REGISTER_PATH = '/api/oauth/register';
export const REVOKE_PATH = '/api/oauth/revoke';
// Served by the console SPA (assets fallback), which holds the admin session.
export const CONSENT_PATH = '/oauth/consent';
export const PROTECTED_RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';
export const AUTHORIZATION_SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server';

export function issuerFor(requestUrl: string): string {
  return new URL(requestUrl).origin;
}

export function resourceFor(requestUrl: string): string {
  return `${issuerFor(requestUrl)}${MCP_PATH}`;
}

// RFC 9728 §3.1: metadata for resource https://host/mcp lives at
// /.well-known/oauth-protected-resource/mcp. ChatGPT also probes the root
// path, so both serve the same document.
export function resourceMetadataUrl(requestUrl: string): string {
  return `${issuerFor(requestUrl)}${PROTECTED_RESOURCE_METADATA_PATH}${MCP_PATH}`;
}

// RFC 8707 resource values are compared after trimming one trailing slash,
// so `https://host/mcp/` and `https://host/mcp` name the same resource.
export function normalizeResource(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}

export function protectedResourceMetadata(requestUrl: string) {
  const issuer = issuerFor(requestUrl);
  return {
    resource: resourceFor(requestUrl),
    authorization_servers: [issuer],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'MailCast MCP',
    resource_documentation: 'https://github.com/LiaoGuoYin/MailCast',
  };
}

export function authorizationServerMetadata(requestUrl: string) {
  const issuer = issuerFor(requestUrl);
  return {
    issuer,
    authorization_endpoint: `${issuer}${AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${TOKEN_PATH}`,
    registration_endpoint: `${issuer}${REGISTER_PATH}`,
    revocation_endpoint: `${issuer}${REVOKE_PATH}`,
    scopes_supported: [...OAUTH_SCOPES],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    // RFC 9207: every authorization response, errors included, carries `iss`.
    // ChatGPT then uses its stable callback URL.
    authorization_response_iss_parameter_supported: true,
    // client_id_metadata_document_supported is deliberately absent: ChatGPT
    // prefers CIMD when advertised, and its metadata document cannot be
    // fetched from a Worker, so it must fall back to registration_endpoint.
    service_documentation: 'https://github.com/LiaoGuoYin/MailCast',
  };
}

export function bearerChallenge(
  requestUrl: string,
  error?: { code: 'invalid_token' | 'insufficient_scope'; description: string },
): string {
  const parts = [
    'Bearer realm="mailcast-mcp"',
    `resource_metadata="${resourceMetadataUrl(requestUrl)}"`,
    `scope="${OAUTH_SCOPES.join(' ')}"`,
  ];
  if (error) {
    parts.push(`error="${error.code}"`, `error_description="${error.description}"`);
  }
  return parts.join(', ');
}
