// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { getTokenVault, type TokenVault } from '../src/auth/token-vault';

// Keys are generated per run; none of them is a real Secret.
const randomKey = (bytes = 32) => Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64');
const KEY = randomKey();
const TOKEN = `mc_${'v'.repeat(43)}`;

async function vaultFor(key: string): Promise<TokenVault> {
  const state = await getTokenVault({ TOKEN_VAULT_KEY: key });
  expect(state.status).toBe('ready');
  return state.vault!;
}

describe('token vault', () => {
  it('round-trips a token across instances of the same key, with a fresh IV each time', async () => {
    const vault = await vaultFor(KEY);
    const sealed = await vault.seal(TOKEN, 'hash-1');
    expect(sealed).not.toContain(TOKEN.slice(3));
    expect(await vault.seal(TOKEN, 'hash-1')).not.toBe(sealed);
    // Surrounding whitespace from `wrangler secret put` is tolerated.
    const later = await vaultFor(` ${KEY}\n`);
    expect(later.canOpen(sealed)).toBe(true);
    expect(await later.open(sealed, 'hash-1')).toBe(TOKEN);
  });

  it('rejects tampering and a ciphertext moved to another row', async () => {
    const vault = await vaultFor(KEY);
    const sealed = await vault.seal(TOKEN, 'hash-1');
    expect(await vault.open(sealed, 'hash-2')).toBeNull();
    const parts = sealed.split('.');
    parts[3] = (parts[3][0] === 'A' ? 'B' : 'A') + parts[3].slice(1);
    expect(await vault.open(parts.join('.'), 'hash-1')).toBeNull();
    expect(await vault.open('garbage', 'hash-1')).toBeNull();
  });

  it('knows that a ciphertext belongs to another key', async () => {
    const sealed = await (await vaultFor(KEY)).seal(TOKEN, 'h');
    const rotated = await vaultFor(randomKey());
    expect(rotated.canOpen(sealed)).toBe(false);
    expect(rotated.canOpen('')).toBe(false);
    expect(await rotated.open(sealed, 'h')).toBeNull();
  });

  it('is disabled, not weakened, without a usable key', async () => {
    const missing = { status: 'missing', vault: null };
    const invalid = { status: 'invalid', vault: null };
    expect(await getTokenVault({})).toEqual(missing);
    expect(await getTokenVault({ TOKEN_VAULT_KEY: '   ' })).toEqual(missing);
    for (const key of [
      randomKey(16),
      'not a key, just a passphrase!',
      'A'.repeat(43) + '=', // 32 bytes, but a placeholder
      '0123456789abcdef'.repeat(4), // hex is also valid base64, for 48 bytes
    ]) {
      expect(await getTokenVault({ TOKEN_VAULT_KEY: key })).toEqual(invalid);
    }
    expect(await getTokenVault({ TOKEN_VAULT_KEY: KEY, ADMIN_PASSWORD: KEY })).toEqual(invalid);
  });
});
