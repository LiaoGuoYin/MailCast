import { randomCredential, sha256Base64Url, timingSafeEqual } from './crypto';

// Two ways a client can identify itself, both from the MCP authorization spec:
// - Client ID Metadata Documents: client_id is an https URL whose JSON lists
//   the client's redirect URIs. ChatGPT uses https://chatgpt.com/oauth/client.json.
//   Nothing is stored; the document is the registration.
// - Dynamic Client Registration (RFC 7591) for clients without a metadata URL.
// Registration grants nothing by itself: every authorization still needs the
// administrator's explicit consent in the console.

export type ClientAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

export interface OAuthClient {
  clientId: string;
  clientName: string;
  clientUri: string;
  redirectUris: string[];
  authMethod: ClientAuthMethod;
  secretHash: string;
  // 'metadata' clients are identified by a URL on a domain the client controls;
  // 'registered' clients chose their own name, so the consent screen says so.
  source: 'metadata' | 'registered';
}

export type ClientError = { error: string; description: string };

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 512;
const MAX_NAME_LENGTH = 120;
const MAX_REGISTERED_CLIENTS = 500;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const MAX_REGISTRATIONS_PER_IP = 20;
const METADATA_TIMEOUT_MS = 5000;
const METADATA_MAX_BYTES = 16 * 1024;
const METADATA_CACHE_MS = 10 * 60 * 1000;
const CLIENT_ID_PREFIX = 'mcc_';
const CLIENT_SECRET_PREFIX = 'mcs_';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

interface ClientRow {
  client_id: string;
  client_secret_hash: string;
  client_name: string;
  client_uri: string;
  redirect_uris: string;
  token_endpoint_auth_method: ClientAuthMethod;
}

export function isMetadataClientId(clientId: string): boolean {
  return clientId.startsWith('https://');
}

// OAuth 2.1 §2.3.1 / RFC 8252 §7.3: https anywhere, plain http only on the
// loopback interface for native apps. Fragments are forbidden.
export function validateRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.length > MAX_URI_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.hash || raw.includes('#')) return null;
  if (url.username || url.password) return null;
  if (url.protocol === 'https:') return raw;
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname === '::1' ? '[::1]' : url.hostname)) return raw;
  return null;
}

// ---- Dynamic Client Registration ----

const registrationsByIp = new Map<string, number[]>();

function allowRegistration(ip: string, now: number): boolean {
  const key = ip || '__local__';
  const recent = (registrationsByIp.get(key) ?? []).filter((t) => t > now - REGISTER_WINDOW_MS);
  if (recent.length >= MAX_REGISTRATIONS_PER_IP) {
    registrationsByIp.set(key, recent);
    return false;
  }
  recent.push(now);
  registrationsByIp.set(key, recent);
  if (registrationsByIp.size > 1000) registrationsByIp.clear();
  return true;
}

export function resetRegistrationRateLimit(): void {
  registrationsByIp.clear();
}

export async function registerClient(
  db: D1Database,
  body: unknown,
  ipAddress: string,
  now = new Date(),
): Promise<{ ok: true; response: Record<string, unknown> } | { ok: false; status: 400 | 429 | 503; error: ClientError }> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: { error: 'invalid_client_metadata', description: 'Body must be a JSON object' } };
  }
  const meta = body as Record<string, unknown>;

  if (!Array.isArray(meta.redirect_uris) || meta.redirect_uris.length === 0) {
    return { ok: false, status: 400, error: { error: 'invalid_redirect_uri', description: 'redirect_uris is required' } };
  }
  if (meta.redirect_uris.length > MAX_REDIRECT_URIS) {
    return { ok: false, status: 400, error: { error: 'invalid_redirect_uri', description: `At most ${MAX_REDIRECT_URIS} redirect_uris` } };
  }
  const redirectUris: string[] = [];
  for (const entry of meta.redirect_uris) {
    const valid = validateRedirectUri(entry);
    if (!valid) {
      return {
        ok: false,
        status: 400,
        error: { error: 'invalid_redirect_uri', description: 'redirect_uris must be https URLs or http loopback URLs without fragments' },
      };
    }
    if (!redirectUris.includes(valid)) redirectUris.push(valid);
  }

  const authMethod = meta.token_endpoint_auth_method === undefined ? 'none' : meta.token_endpoint_auth_method;
  if (authMethod !== 'none' && authMethod !== 'client_secret_post' && authMethod !== 'client_secret_basic') {
    return { ok: false, status: 400, error: { error: 'invalid_client_metadata', description: 'Unsupported token_endpoint_auth_method' } };
  }
  const grantTypes = meta.grant_types === undefined ? ['authorization_code', 'refresh_token'] : meta.grant_types;
  if (!Array.isArray(grantTypes) || grantTypes.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
    return { ok: false, status: 400, error: { error: 'invalid_client_metadata', description: 'Only authorization_code and refresh_token grants are supported' } };
  }
  const responseTypes = meta.response_types === undefined ? ['code'] : meta.response_types;
  if (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== 'code')) {
    return { ok: false, status: 400, error: { error: 'invalid_client_metadata', description: 'Only the code response type is supported' } };
  }
  const clientName = typeof meta.client_name === 'string' ? meta.client_name.trim().slice(0, MAX_NAME_LENGTH) : '';
  const clientUri = typeof meta.client_uri === 'string' && validateRedirectUri(meta.client_uri) ? meta.client_uri : '';

  if (!allowRegistration(ipAddress, now.getTime())) {
    return { ok: false, status: 429, error: { error: 'slow_down', description: 'Too many client registrations, try again later' } };
  }
  const count = await db.prepare('SELECT COUNT(*) AS count FROM oauth_clients').first<{ count: number }>();
  if ((count?.count ?? 0) >= MAX_REGISTERED_CLIENTS) {
    // Unused registrations are pruned daily by the cron job.
    return { ok: false, status: 503, error: { error: 'temporarily_unavailable', description: 'Client registration limit reached' } };
  }

  const clientId = randomCredential(CLIENT_ID_PREFIX);
  const clientSecret = authMethod === 'none' ? '' : randomCredential(CLIENT_SECRET_PREFIX);
  const secretHash = clientSecret ? await sha256Base64Url(clientSecret) : '';
  const issuedAt = Math.floor(now.getTime() / 1000);

  await db.prepare(`
    INSERT INTO oauth_clients
      (client_id, client_secret_hash, client_name, client_uri, redirect_uris,
       token_endpoint_auth_method, created_ip, created_at, last_used_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).bind(
    clientId,
    secretHash,
    clientName,
    clientUri,
    JSON.stringify(redirectUris),
    authMethod,
    ipAddress.slice(0, 64),
    now.toISOString(),
  ).run();

  return {
    ok: true,
    response: {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_name: clientName,
      ...(clientUri ? { client_uri: clientUri } : {}),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
  };
}

// ---- Client ID Metadata Documents ----

const metadataCache = new Map<string, { client: OAuthClient; expiresAt: number }>();

export function clearClientMetadataCache(): void {
  metadataCache.clear();
}

function metadataUrlProblem(clientId: string, selfHost: string): string | null {
  if (clientId.length > MAX_URI_LENGTH) return 'client_id URL is too long';
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return 'client_id is not a valid URL';
  }
  if (url.protocol !== 'https:') return 'client_id URL must use https';
  if (url.hash || url.username || url.password) return 'client_id URL must not contain a fragment or credentials';
  if (url.pathname === '/' || !url.pathname) return 'client_id URL must contain a path';
  // Workers cannot reach private networks, but refusing IP literals, local
  // names and non-default ports keeps the fetch to public, named HTTPS hosts.
  const host = url.hostname;
  if (url.port) return 'client_id URL must use the default https port';
  if (/^[\d.]+$/.test(host) || host.includes(':') || host.startsWith('[')) return 'client_id URL must use a domain name';
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.')) {
    return 'client_id URL must use a public domain';
  }
  if (host === selfHost) return 'client_id URL must not point at this server';
  return null;
}

async function fetchClientMetadata(clientId: string, selfHost: string): Promise<OAuthClient | ClientError> {
  const problem = metadataUrlProblem(clientId, selfHost);
  if (problem) return { error: 'invalid_client', description: problem };

  const cached = metadataCache.get(clientId);
  if (cached && cached.expiresAt > Date.now()) return cached.client;

  let text: string;
  try {
    const response = await fetch(clientId, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      return { error: 'invalid_client', description: `Client metadata document returned HTTP ${response.status}` };
    }
    const declaredLength = Number(response.headers.get('Content-Length') ?? '0');
    if (declaredLength > METADATA_MAX_BYTES) {
      return { error: 'invalid_client', description: 'Client metadata document is too large' };
    }
    text = await response.text();
  } catch {
    return { error: 'invalid_client', description: 'Client metadata document could not be fetched' };
  }
  if (text.length > METADATA_MAX_BYTES) {
    return { error: 'invalid_client', description: 'Client metadata document is too large' };
  }

  let doc: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    doc = parsed as Record<string, unknown>;
  } catch {
    return { error: 'invalid_client', description: 'Client metadata document is not a JSON object' };
  }
  // The document must name itself, or anyone hosting a copy could claim the identity.
  if (doc.client_id !== clientId) {
    return { error: 'invalid_client', description: 'Client metadata client_id does not match its URL' };
  }
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) {
    return { error: 'invalid_client', description: 'Client metadata has no redirect_uris' };
  }
  const redirectUris = doc.redirect_uris
    .slice(0, MAX_REDIRECT_URIS * 2)
    .map(validateRedirectUri)
    .filter((uri): uri is string => uri !== null);
  if (redirectUris.length === 0) {
    return { error: 'invalid_client', description: 'Client metadata has no usable redirect_uris' };
  }

  const client: OAuthClient = {
    clientId,
    clientName: typeof doc.client_name === 'string' ? doc.client_name.trim().slice(0, MAX_NAME_LENGTH) : '',
    clientUri: typeof doc.client_uri === 'string' && validateRedirectUri(doc.client_uri) ? doc.client_uri : '',
    redirectUris,
    // Metadata-document clients cannot hold a shared secret with us, so they
    // are public clients protected by PKCE and the exact redirect_uri match.
    // A client that also supports private_key_jwt (ChatGPT) falls back to
    // 'none' because this server does not advertise private_key_jwt.
    authMethod: 'none',
    secretHash: '',
    source: 'metadata',
  };
  if (metadataCache.size > 100) metadataCache.clear();
  metadataCache.set(clientId, { client, expiresAt: Date.now() + METADATA_CACHE_MS });
  return client;
}

// ---- Lookup and authentication ----

export async function resolveClient(
  db: D1Database,
  clientId: string,
  requestUrl: string,
): Promise<OAuthClient | ClientError> {
  if (!clientId) return { error: 'invalid_request', description: 'client_id is required' };
  if (isMetadataClientId(clientId)) {
    return fetchClientMetadata(clientId, new URL(requestUrl).hostname);
  }
  if (!clientId.startsWith(CLIENT_ID_PREFIX) || clientId.length > 80) {
    return { error: 'invalid_client', description: 'Unknown client_id' };
  }
  const row = await db.prepare(`
    SELECT client_id, client_secret_hash, client_name, client_uri, redirect_uris, token_endpoint_auth_method
    FROM oauth_clients
    WHERE client_id = ?
  `).bind(clientId).first<ClientRow>();
  if (!row) return { error: 'invalid_client', description: 'Unknown client_id' };
  let redirectUris: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.redirect_uris);
    if (Array.isArray(parsed)) redirectUris = parsed.filter((u): u is string => typeof u === 'string');
  } catch {
    redirectUris = [];
  }
  return {
    clientId: row.client_id,
    clientName: row.client_name,
    clientUri: row.client_uri,
    redirectUris,
    authMethod: row.token_endpoint_auth_method,
    secretHash: row.client_secret_hash,
    source: 'registered',
  };
}

export function isClientError<T extends object>(value: T | ClientError): value is ClientError {
  return 'error' in value;
}

export interface PresentedClientCredentials {
  clientId: string;
  clientSecret: string;
  method: 'basic' | 'post' | 'none';
}

// Reads client credentials from HTTP Basic (RFC 6749 §2.3.1) or the form body.
export function presentedClientCredentials(
  authorization: string | undefined,
  form: URLSearchParams,
): PresentedClientCredentials | ClientError {
  const basic = authorization?.match(/^Basic\s+(.+)$/i);
  if (basic) {
    let decoded: string;
    try {
      decoded = atob(basic[1].trim());
    } catch {
      return { error: 'invalid_client', description: 'Malformed Basic credentials' };
    }
    const sep = decoded.indexOf(':');
    if (sep < 0) return { error: 'invalid_client', description: 'Malformed Basic credentials' };
    const clientId = safeDecode(decoded.slice(0, sep));
    const clientSecret = safeDecode(decoded.slice(sep + 1));
    const formClientId = form.get('client_id');
    if (formClientId && formClientId !== clientId) {
      return { error: 'invalid_request', description: 'client_id does not match the Basic credentials' };
    }
    return { clientId, clientSecret, method: 'basic' };
  }
  const clientSecret = form.get('client_secret') ?? '';
  return { clientId: form.get('client_id') ?? '', clientSecret, method: clientSecret ? 'post' : 'none' };
}

export async function authenticateClient(
  db: D1Database,
  presented: PresentedClientCredentials,
  requestUrl: string,
): Promise<OAuthClient | ClientError> {
  if (!presented.clientId) return { error: 'invalid_client', description: 'client_id is required' };
  // Metadata-document clients are public: the token endpoint only needs to
  // know their id, which the stored code or refresh token is bound to. Their
  // document is not re-fetched here.
  if (isMetadataClientId(presented.clientId)) {
    return {
      clientId: presented.clientId,
      clientName: '',
      clientUri: '',
      redirectUris: [],
      authMethod: 'none',
      secretHash: '',
      source: 'metadata',
    };
  }
  const client = await resolveClient(db, presented.clientId, requestUrl);
  if (isClientError(client)) return { error: 'invalid_client', description: client.description };
  if (client.authMethod === 'none') return client;
  if (!presented.clientSecret || !client.secretHash) {
    return { error: 'invalid_client', description: 'Client authentication required' };
  }
  const presentedHash = await sha256Base64Url(presented.clientSecret);
  if (!timingSafeEqual(presentedHash, client.secretHash)) {
    return { error: 'invalid_client', description: 'Client authentication failed' };
  }
  return client;
}

export async function touchClient(db: D1Database, clientId: string, nowIso: string): Promise<void> {
  if (isMetadataClientId(clientId)) return;
  await db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?').bind(nowIso, clientId).run();
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}
