import { randomCredential, sha256Base64Url, timingSafeEqual } from './crypto';

// Clients identify themselves through Dynamic Client Registration (RFC 7591).
// ChatGPT registers once per MCP connection and reuses that client for every
// later authorization and refresh, so a client with an active grant must stay
// valid. Client ID Metadata Documents are deliberately not advertised:
// fetching ChatGPT's document from a Worker is refused by its CDN (Workers
// send a CF-Worker header), so advertising support would break ChatGPT.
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
}

export type ClientError = { error: string; description: string };

const MAX_REDIRECT_URIS = 10;
const MAX_URI_LENGTH = 512;
const MAX_NAME_LENGTH = 120;
// Above this, registering evicts the least recently used client that holds
// no active grant, so junk registrations cannot lock out a real client.
export const MAX_REGISTERED_CLIENTS = 2000;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
export const MAX_REGISTRATIONS_PER_NETWORK = 20;
const CLIENT_ID_PREFIX = 'mcc_';
const CLIENT_SECRET_PREFIX = 'mcs_';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);
const SUPPORTED_AUTH_METHODS: readonly ClientAuthMethod[] = ['none', 'client_secret_post', 'client_secret_basic'];

interface ClientRow {
  client_id: string;
  client_secret_hash: string;
  client_name: string;
  client_uri: string;
  redirect_uris: string;
  token_endpoint_auth_method: ClientAuthMethod;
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
  if (isLoopbackUrl(url)) return raw;
  return null;
}

function isLoopbackUrl(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname === '::1' ? '[::1]' : url.hostname);
}

// OAuth 2.1 §2.3.1 / RFC 8252 §7.3: native apps listen on an ephemeral
// loopback port, so for a registered http loopback URI the port is ignored
// and everything else must match exactly. Any other URI needs an exact
// string match; no prefix or wildcard matching.
export function matchRegisteredRedirectUri(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let target: URL;
  try {
    target = new URL(requested);
  } catch {
    return false;
  }
  if (!isLoopbackUrl(target) || validateRedirectUri(requested) === null) return false;
  return registered.some((entry) => {
    let candidate: URL;
    try {
      candidate = new URL(entry);
    } catch {
      return false;
    }
    return isLoopbackUrl(candidate)
      && candidate.hostname === target.hostname
      && candidate.pathname === target.pathname
      && candidate.search === target.search;
  });
}

// The rate-limit key: an IPv4 address, or the /64 of an IPv6 address, since
// one IPv6 client can usually rotate through its whole /64.
export function networkBucket(ip: string): string {
  const value = ip.trim().toLowerCase();
  if (!value.includes(':')) return value.slice(0, 64);
  const [head, tail = ''] = value.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = value.includes('::') && tail ? tail.split(':') : [];
  const missing = Math.max(0, 8 - headParts.length - tailParts.length);
  const groups = value.includes('::') ? [...headParts, ...Array(missing).fill('0'), ...tailParts] : headParts;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '') || '0').join(':')}::/64`;
}

// ---- Dynamic Client Registration ----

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

  // RFC 7591 §3.2.1 lets the server replace requested metadata with what it
  // actually supports, and clients must use the values it returns. Rejecting
  // anything unfamiliar would break clients that list extra grants or prefer
  // private_key_jwt, so only a request that cannot work at all is refused.
  const requestedAuth = meta.token_endpoint_auth_method;
  if (requestedAuth !== undefined && typeof requestedAuth !== 'string') {
    return { ok: false, status: 400, error: { error: 'invalid_client_metadata', description: 'token_endpoint_auth_method must be a string' } };
  }
  const authMethod: ClientAuthMethod = SUPPORTED_AUTH_METHODS.includes(requestedAuth as ClientAuthMethod)
    ? requestedAuth as ClientAuthMethod
    // Unsupported methods (private_key_jwt, tls_client_auth, …) become a
    // public client, protected by PKCE and the registered redirect URIs.
    : 'none';
  if (meta.grant_types !== undefined
    && (!Array.isArray(meta.grant_types) || !meta.grant_types.includes('authorization_code'))) {
    return { ok: false, status: 400, error: { error: 'invalid_client_metadata', description: 'grant_types must include authorization_code' } };
  }
  if (meta.response_types !== undefined
    && (!Array.isArray(meta.response_types) || !meta.response_types.includes('code'))) {
    return { ok: false, status: 400, error: { error: 'invalid_client_metadata', description: 'response_types must include code' } };
  }
  const clientName = typeof meta.client_name === 'string' ? meta.client_name.trim().slice(0, MAX_NAME_LENGTH) : '';
  const clientUri = typeof meta.client_uri === 'string' && validateRedirectUri(meta.client_uri) ? meta.client_uri : '';

  const bucket = networkBucket(ipAddress);
  const windowStart = new Date(now.getTime() - REGISTER_WINDOW_MS).toISOString();
  const clientId = randomCredential(CLIENT_ID_PREFIX);
  const clientSecret = authMethod === 'none' ? '' : randomCredential(CLIENT_SECRET_PREFIX);
  const secretHash = clientSecret ? await sha256Base64Url(clientSecret) : '';
  const issuedAt = Math.floor(now.getTime() / 1000);

  // Both limits are evaluated inside one D1 transaction, in the statements
  // that write, so concurrent registrations cannot all pass a check made
  // before any of them inserted. Counted in D1 rather than per isolate, so
  // the limit holds however many Worker instances serve the requests.
  const underRateLimit = `(SELECT COUNT(*) FROM oauth_clients WHERE created_ip_bucket = ? AND created_at > ?) < ?`;
  const rateBinds = [bucket, windowStart, MAX_REGISTRATIONS_PER_NETWORK];
  const [evicted, inserted] = await db.batch([
    // At capacity, make room by evicting the least recently used clients
    // that no grant depends on. A rate-limited request evicts nothing.
    db.prepare(`
      DELETE FROM oauth_clients WHERE ${underRateLimit} AND client_id IN (
        SELECT c.client_id FROM oauth_clients c
        WHERE NOT EXISTS (${activeGrantForClientSql('c.client_id')})
        ORDER BY COALESCE(c.last_used_at, c.created_at) ASC
        LIMIT MAX(0, (SELECT COUNT(*) FROM oauth_clients) - ? + 1)
      )
    `).bind(...rateBinds, MAX_REGISTERED_CLIENTS),
    db.prepare(`
      INSERT INTO oauth_clients
        (client_id, client_secret_hash, client_name, client_uri, redirect_uris,
         token_endpoint_auth_method, created_ip_bucket, created_at, last_used_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL
      WHERE ${underRateLimit} AND (SELECT COUNT(*) FROM oauth_clients) < ?
    `).bind(
      clientId,
      secretHash,
      clientName,
      clientUri,
      JSON.stringify(redirectUris),
      authMethod,
      bucket,
      now.toISOString(),
      ...rateBinds,
      MAX_REGISTERED_CLIENTS,
    ),
  ]);
  if (Number(inserted.meta.changes ?? 0) !== 1) {
    // Nothing was evicted for a rate-limited request, so evictions here mean
    // the network was under its limit and the table is full of clients that
    // grants still depend on.
    const rateLimited = Number(evicted.meta.changes ?? 0) === 0 && await networkAtLimit(db, bucket, windowStart);
    return rateLimited
      ? { ok: false, status: 429, error: { error: 'slow_down', description: 'Too many client registrations, try again later' } }
      : { ok: false, status: 503, error: { error: 'temporarily_unavailable', description: 'Client registration limit reached' } };
  }

  return {
    ok: true,
    response: {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      // 0 = never expires: the client stays valid while a grant uses it.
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

async function networkAtLimit(db: D1Database, bucket: string, windowStart: string): Promise<boolean> {
  const recent = await db.prepare(`
    SELECT COUNT(*) AS count FROM oauth_clients WHERE created_ip_bucket = ? AND created_at > ?
  `).bind(bucket, windowStart).first<{ count: number }>();
  return (recent?.count ?? 0) >= MAX_REGISTRATIONS_PER_NETWORK;
}

// A subquery correlated on `clientIdColumn`: a row exists while some
// unrevoked OAuth grant was issued to that client. Such a client is never
// evicted or pruned, because its connection would fail with invalid_client
// on the next refresh.
export function activeGrantForClientSql(clientIdColumn: string): string {
  return `
    SELECT 1 FROM agent_tokens a
    WHERE a.kind = 'oauth' AND a.oauth_client_id = ${clientIdColumn} AND a.revoked_at IS NULL`;
}

// ---- Lookup and authentication ----

export async function resolveClient(
  db: D1Database,
  clientId: string,
): Promise<OAuthClient | ClientError> {
  if (!clientId) return { error: 'invalid_request', description: 'client_id is required' };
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
): Promise<OAuthClient | ClientError> {
  if (!presented.clientId) return { error: 'invalid_client', description: 'client_id is required' };
  const client = await resolveClient(db, presented.clientId);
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
  await db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?').bind(nowIso, clientId).run();
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}
