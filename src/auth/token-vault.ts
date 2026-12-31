// Recoverable storage for static Agent Tokens so the console can copy a token
// again without revoking it.
//
// Why derive the key from ADMIN_PASSWORD instead of adding a new Secret:
// every instance already has that Secret, admin sessions are already bound to
// it (see session.ts), and anyone holding it can sign in and mint tokens
// anyway, so it grants nothing new. D1 alone (a dump, a leaked backup) is not
// enough to decrypt. Rotating the password makes old ciphertexts unreadable;
// the tokens keep working through their hash, and the console offers to issue
// a new copyable token instead.

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const VERSION = 'v1';
const HKDF_SALT = encoder.encode('mailcast:agent-token-vault');
const IV_BYTES = 12;

export interface TokenVault {
  keyId: string;
  seal(token: string, aad: string): Promise<string>;
  open(sealed: string, aad: string): Promise<string | null>;
}

export type SealedState = 'available' | 'key_changed' | 'missing';

const vaultCache = new Map<string, Promise<TokenVault>>();

export function getTokenVault(secret: string): Promise<TokenVault> {
  // Cache per isolate: HKDF is cheap but runs on every token list request.
  let vault = vaultCache.get(secret);
  if (!vault) {
    vault = createTokenVault(secret);
    if (vaultCache.size > 4) vaultCache.clear();
    vaultCache.set(secret, vault);
  }
  return vault;
}

async function createTokenVault(secret: string): Promise<TokenVault> {
  const ikm = await crypto.subtle.importKey('raw', encoder.encode(secret), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: encoder.encode('aes-256-gcm:v1') },
    ikm,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  // A separate HKDF output identifies the key without revealing key bits, so
  // the console can tell "encrypted under an older password" from "corrupt".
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

function encodeBase64Url(value: Uint8Array): string {
  let binary = '';
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
