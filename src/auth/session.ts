const SESSION_BYTES = 32;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const encoder = new TextEncoder();

export interface AdminSession {
  token: string;
  expires_at: string;
}

export async function createAdminSession(db: D1Database, password: string): Promise<AdminSession> {
  const session = await newSession(password);
  const now = new Date().toISOString();
  await db.batch([
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').bind(now),
    db.prepare(
      'INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)',
    ).bind(session.tokenHash, now, session.expiresAt),
  ]);
  return { token: session.token, expires_at: session.expiresAt };
}

export async function verifyAdminSession(db: D1Database, token: string, password: string): Promise<boolean> {
  if (!SESSION_TOKEN_RE.test(token)) return false;
  const tokenHash = await hashSessionToken(token, password);
  const row = await db.prepare(
    'SELECT token_hash FROM admin_sessions WHERE token_hash = ? AND expires_at > ?',
  ).bind(tokenHash, new Date().toISOString()).first<{ token_hash: string }>();
  return row !== null;
}

export async function deleteAdminSession(db: D1Database, token: string, password: string): Promise<void> {
  if (!SESSION_TOKEN_RE.test(token)) return;
  await db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?')
    .bind(await hashSessionToken(token, password))
    .run();
}

export async function deleteOtherAdminSessions(
  db: D1Database,
  keepToken: string,
  password: string,
): Promise<number> {
  const now = new Date().toISOString();
  if (!SESSION_TOKEN_RE.test(keepToken)) {
    const res = await db.prepare('DELETE FROM admin_sessions').run();
    return res.meta.changes ?? 0;
  }
  const keepHash = await hashSessionToken(keepToken, password);
  const res = await db.prepare(
    'DELETE FROM admin_sessions WHERE token_hash <> ? OR expires_at <= ?',
  ).bind(keepHash, now).run();
  return res.meta.changes ?? 0;
}

export async function countActiveAdminSessions(db: D1Database): Promise<number> {
  const row = await db.prepare(
    'SELECT COUNT(*) AS count FROM admin_sessions WHERE expires_at > ?',
  ).bind(new Date().toISOString()).first<{ count: number }>();
  return row?.count ?? 0;
}

export async function hashSessionToken(token: string, password: string): Promise<string> {
  // Bind sessions to the deployed Secret without storing a reusable password verifier in D1.
  // A different Secret invalidates old sessions without a cross-instance rotation race.
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(token));
  return encodeBase64Url(new Uint8Array(digest));
}

async function newSession(password: string): Promise<{
  token: string;
  tokenHash: string;
  expiresAt: string;
}> {
  const token = encodeBase64Url(crypto.getRandomValues(new Uint8Array(SESSION_BYTES)));
  return {
    token,
    tokenHash: await hashSessionToken(token, password),
    expiresAt: new Date(Date.now() + SESSION_TTL_MS).toISOString(),
  };
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
