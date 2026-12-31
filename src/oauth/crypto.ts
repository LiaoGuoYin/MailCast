const encoder = new TextEncoder();

export function encodeBase64Url(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// 32 random bytes = 256 bits; the prefix tells credential kinds apart in
// logs and lets the MCP handler route a bearer without a database lookup.
export function randomCredential(prefix: string): string {
  return `${prefix}${encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
}

// Credentials are stored as unsalted SHA-256: they are 256-bit random values,
// so a hash lookup is safe and gives O(1) verification.
export async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return encodeBase64Url(new Uint8Array(digest));
}

const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export function isPkceChallenge(value: string): boolean {
  return PKCE_CHALLENGE_RE.test(value);
}

export async function verifyPkce(verifier: string, challenge: string): Promise<boolean> {
  if (!PKCE_VERIFIER_RE.test(verifier)) return false;
  return timingSafeEqual(await sha256Base64Url(verifier), challenge);
}

export function timingSafeEqual(a: string, b: string): boolean {
  const left = encoder.encode(a);
  const right = encoder.encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}
