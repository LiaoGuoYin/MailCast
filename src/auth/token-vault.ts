// Recoverable storage for static Agent Tokens, so the console can copy one
// again without revoking it.
//
// The key is its own Secret (`openssl rand -base64 32`), not ADMIN_PASSWORD:
// a password is low-entropy, so a leaked D1 dump could be brute-forced
// offline, and rotating it would strand every stored token. Without a usable
// key, tokens are stored as a hash only and shown once, never sealed weakly.

const KEY_BYTES = 32;
const IV_BYTES = 12;
const encoder = new TextEncoder();

export interface TokenVault {
  // The row's token hash is bound as AAD, so a sealed value cannot be moved to another row.
  seal(token: string, tokenHash: string): Promise<string>;
  open(sealed: string, tokenHash: string): Promise<string | null>;
  /** Whether `sealed` was written under this key, without decrypting it. */
  canOpen(sealed: string): boolean;
}

export type TokenVaultState =
  | { status: 'ready'; vault: TokenVault }
  | { status: 'missing' | 'invalid'; vault: null };

export async function getTokenVault(
  env: { TOKEN_VAULT_KEY?: string; ADMIN_PASSWORD?: string },
): Promise<TokenVaultState> {
  const raw = env.TOKEN_VAULT_KEY?.trim() ?? '';
  if (!raw) return { status: 'missing', vault: null };
  const bytes = decodeBase64(raw);
  // The distinct-byte check only catches placeholders such as 'AAAA…'.
  if (bytes?.length !== KEY_BYTES || new Set(bytes).size < 16 || raw === env.ADMIN_PASSWORD) {
    return { status: 'invalid', vault: null };
  }
  return { status: 'ready', vault: await createVault(bytes) };
}

async function createVault(keyBytes: Uint8Array): Promise<TokenVault> {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  // Tags each ciphertext with its key, so a rotated key shows as "cannot copy".
  const digest = await crypto.subtle.digest('SHA-256', keyBytes);
  const prefix = `v1.${encodeBase64(new Uint8Array(digest).slice(0, 6))}.`;

  return {
    canOpen: (sealed) => sealed.startsWith(prefix),
    async seal(token, tokenHash) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(tokenHash) }, key, encoder.encode(token),
      );
      return `${prefix}${encodeBase64(iv)}.${encodeBase64(new Uint8Array(ciphertext))}`;
    },
    async open(sealed, tokenHash) {
      if (!sealed.startsWith(prefix)) return null;
      const [iv, ciphertext] = sealed.slice(prefix.length).split('.').map(decodeBase64);
      if (!iv || !ciphertext) return null;
      try {
        return new TextDecoder().decode(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: encoder.encode(tokenHash) }, key, ciphertext,
        ));
      } catch {
        return null;
      }
    },
  };
}

function encodeBase64(value: Uint8Array): string {
  return btoa(String.fromCharCode(...value));
}

function decodeBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}
