// @vitest-environment node
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeVaultKey, getTokenVault, sealedState, type TokenVault } from '../src/auth/token-vault';

// Fixture keys only: generated per run or obviously fake patterns.
function randomKey(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64');
}
const KEY = randomKey();
// Deterministic and public, so obviously not a real key.
const FAKE_HEX_KEY = createHash('sha256').update('mailcast-test-vault-key').digest('hex');
const TOKEN = `mc_${'v'.repeat(43)}`;

async function vaultFor(key: string): Promise<TokenVault> {
  const state = await getTokenVault({ TOKEN_VAULT_KEY: key });
  expect(state.status).toBe('ready');
  return state.vault!;
}

describe('token vault', () => {
  it('round-trips a token and never embeds it in the ciphertext', async () => {
    const vault = await vaultFor(KEY);
    const sealed = await vault.seal(TOKEN, 'hash-1');
    expect(sealed.startsWith(`v1.${vault.keyId}.`)).toBe(true);
    expect(sealed).not.toContain(TOKEN.slice(3));
    expect(await vault.open(sealed, 'hash-1')).toBe(TOKEN);
    expect(sealedState(sealed, vault.keyId)).toBe('available');
  });

  it('uses a fresh IV per seal', async () => {
    const vault = await vaultFor(KEY);
    expect(await vault.seal(TOKEN, 'h')).not.toBe(await vault.seal(TOKEN, 'h'));
  });

  it('binds the ciphertext to its row through the AAD', async () => {
    const vault = await vaultFor(KEY);
    const sealed = await vault.seal(TOKEN, 'hash-1');
    // A ciphertext copied onto another row (another token hash) will not open.
    expect(await vault.open(sealed, 'hash-2')).toBeNull();
  });

  it('rejects tampering', async () => {
    const vault = await vaultFor(KEY);
    const sealed = await vault.seal(TOKEN, 'h');
    const parts = sealed.split('.');
    const flipped = parts[3][0] === 'A' ? 'B' : 'A';
    parts[3] = flipped + parts[3].slice(1);
    expect(await vault.open(parts.join('.'), 'h')).toBeNull();
    expect(await vault.open('garbage', 'h')).toBeNull();
  });

  it('reports key_changed for ciphertexts sealed under another key', async () => {
    const before = await vaultFor(KEY);
    const after = await vaultFor(randomKey());
    const sealed = await before.seal(TOKEN, 'h');
    expect(after.keyId).not.toBe(before.keyId);
    expect(await after.open(sealed, 'h')).toBeNull();
    expect(sealedState(sealed, after.keyId)).toBe('key_changed');
    expect(sealedState('', after.keyId)).toBe('missing');
  });

  it('derives the same key id for the same key (stable across isolates)', async () => {
    const a = await vaultFor(KEY);
    const sealed = await a.seal(TOKEN, 'h');
    // Bypass the per-isolate cache by filling it with other keys.
    for (let i = 0; i < 6; i += 1) await vaultFor(randomKey());
    const b = await vaultFor(KEY);
    expect(b).not.toBe(a);
    expect(b.keyId).toBe(a.keyId);
    expect(await b.open(sealed, 'h')).toBe(TOKEN);
  });

  it('accepts the same key as base64, base64url, or hex', async () => {
    const bytes = Buffer.from(FAKE_HEX_KEY, 'hex');
    const fromHex = await vaultFor(FAKE_HEX_KEY);
    const fromBase64 = await vaultFor(bytes.toString('base64'));
    const fromBase64Url = await vaultFor(bytes.toString('base64url'));
    expect(fromBase64.keyId).toBe(fromHex.keyId);
    expect(fromBase64Url.keyId).toBe(fromHex.keyId);
    // Surrounding whitespace from `wrangler secret put` is tolerated.
    expect((await vaultFor(`  ${FAKE_HEX_KEY}\n`)).keyId).toBe(fromHex.keyId);
  });

  it('is disabled, not weakened, without a usable key', async () => {
    expect(await getTokenVault({})).toEqual({ status: 'missing', vault: null });
    expect(await getTokenVault({ TOKEN_VAULT_KEY: '   ' })).toEqual({ status: 'missing', vault: null });
    // Too short (16 bytes), not an encoding, or odd-length hex.
    expect(await getTokenVault({ TOKEN_VAULT_KEY: randomKey(16) })).toEqual({ status: 'invalid', vault: null });
    expect(await getTokenVault({ TOKEN_VAULT_KEY: 'not a key, just a passphrase!' })).toEqual({ status: 'invalid', vault: null });
    expect(decodeVaultKey(`${FAKE_HEX_KEY}0`)).toBeNull();
    // 48 hex digits are 24 bytes, even though they also parse as base64.
    expect(decodeVaultKey(FAKE_HEX_KEY.slice(0, 48))).toBeNull();
    // Long enough, but placeholders rather than random bytes.
    expect(decodeVaultKey('A'.repeat(44))).toBeNull();
    expect(decodeVaultKey('0123456789abcdef'.repeat(4))).toBeNull();
  });

  it('refuses a key that equals ADMIN_PASSWORD', async () => {
    const shared = randomKey();
    expect(await getTokenVault({ TOKEN_VAULT_KEY: shared, ADMIN_PASSWORD: shared })).toEqual({ status: 'invalid', vault: null });
    expect((await getTokenVault({ TOKEN_VAULT_KEY: shared, ADMIN_PASSWORD: 'test-admin-password-0001' })).status).toBe('ready');
  });
});
