import { decodeBase64Url, encodeBase64Url } from '../utils/base64url';

// Recoverable storage for static Agent Tokens so the console can copy a token
// again without revoking it.
//
// The key comes from its own Secret, TOKEN_VAULT_KEY: 32+ random bytes,
// base64 or hex encoded (`openssl rand -base64 32`). Why not ADMIN_PASSWORD:
// a password is low-entropy, so a leaked D1 dump would let an attacker
// brute-force it offline and decrypt every stored token; and rotating the
// password would silently strand every copyable token. An independent random
// key makes the ciphertexts useless without the Secret and keeps the two
// rotations separate.
//
// Without a usable key the vault is disabled, not weakened: new tokens are
// shown once and stored as a hash only, as before 0007, and copy is refused.
// Existing tokens always keep authenticating through their hash.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const VERSION = 'v1';
const HKDF_SALT = encoder.encode('mailcast:agent-token-vault');
const IV_BYTES = 12;
const MIN_KEY_BYTES = 32;
const MIN_DISTINCT_KEY_BYTES = 16;
const HEX_KEY_RE = /^[0-9a-fA-F]+$/;
const BASE64_KEY_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;

export interface TokenVault {
  keyId: string;
  seal(token: string, aad: string): Promise<string>;
  open(sealed: string, aad: string): Promise<string | null>;
}

// `missing`: TOKEN_VAULT_KEY is not set. `invalid`: it is set but does not
// decode to at least 32 bytes (or reuses ADMIN_PASSWORD).
export type TokenVaultStatus = 'ready' | 'missing' | 'invalid';

export interface TokenVaultState {
  status: TokenVaultStatus;
  vault: TokenVault | null;
}

export type SealedState = 'available' | 'key_changed' | 'missing';

interface VaultEnv {
  TOKEN_VAULT_KEY?: string;
  ADMIN_PASSWORD?: string;
}

const vaultCache = new Map<string, Promise<TokenVault>>();

export function decodeVaultKey(raw: string): Uint8Array | null {
  const value = raw.trim();
  if (!value) return null;
  let bytes: Uint8Array | null = null;
  if (HEX_KEY_RE.test(value)) {
    // A pure-hex value is only ever read as hex. Falling back to base64
    // would accept a 48-digit hex string (24 bytes) as 36 "bytes" of key.
    if (value.length % 2 !== 0) return null;
    bytes = new Uint8Array(value.length / 2);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  } else if (BASE64_KEY_RE.test(value)) {
    try {
      bytes = decodeBase64Url(value);
    } catch {
      bytes = null;
    }
  }
  if (!bytes || bytes.length < MIN_KEY_BYTES) return null;
  // Not an entropy measurement, only a guard against placeholders such as
  // 'aaaa…' or a short repeated pattern: 32 random bytes almost always hold
  // about 30 distinct values.
  return new Set(bytes).size >= MIN_DISTINCT_KEY_BYTES ? bytes : null;
}

export async function getTokenVault(env: VaultEnv): Promise<TokenVaultState> {
  const raw = env.TOKEN_VAULT_KEY ?? '';
  if (!raw.trim()) return { status: 'missing', vault: null };
  // Reusing the admin password would bring back the offline brute-force risk
  // this Secret exists to remove.
  if (env.ADMIN_PASSWORD && raw.trim() === env.ADMIN_PASSWORD) return { status: 'invalid', vault: null };
  const keyBytes = decodeVaultKey(raw);
  if (!keyBytes) return { status: 'invalid', vault: null };

  // Cache per isolate: key import runs on every token list request.
  const cacheKey = encodeBase64Url(keyBytes);
  let vault = vaultCache.get(cacheKey);
  if (!vault) {
    vault = createTokenVault(keyBytes);
    if (vaultCache.size > 4) vaultCache.clear();
    vaultCache.set(cacheKey, vault);
  }
  return { status: 'ready', vault: await vault };
}

async function createTokenVault(keyBytes: Uint8Array): Promise<TokenVault> {
  // The input is already uniformly random, so HKDF only separates the
  // encryption key from the public key identifier.
  const ikm = await crypto.subtle.importKey('raw', keyBytes, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: encoder.encode('aes-256-gcm:v1') },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  // A separate HKDF output identifies the key without revealing key bits, so
  // the console can tell "sealed under an older key" from "corrupt".
  const kidBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: encoder.encode('key-id:v1') },
    ikm,
    48,
  );
  const keyId = encodeBase64Url(new Uint8Array(kidBits));

  return {
    keyId,
    async seal(token, aad) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
        key,
        encoder.encode(token),
      );
      return [VERSION, keyId, encodeBase64Url(iv), encodeBase64Url(new Uint8Array(ciphertext))].join('.');
    },
    async open(sealed, aad) {
      const parts = sealed.split('.');
      if (parts.length !== 4 || parts[0] !== VERSION || parts[1] !== keyId) return null;
      try {
        const plaintext = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: decodeBase64Url(parts[2]), additionalData: encoder.encode(aad) },
          key,
          decodeBase64Url(parts[3]),
        );
        return decoder.decode(plaintext);
      } catch {
        return null;
      }
    },
  };
}

export function sealedState(sealed: string, keyId: string): SealedState {
  if (!sealed) return 'missing';
  const parts = sealed.split('.');
  return parts.length === 4 && parts[0] === VERSION && parts[1] === keyId ? 'available' : 'key_changed';
}
