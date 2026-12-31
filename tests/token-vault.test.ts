// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { getTokenVault, sealedState } from '../src/auth/token-vault';

// Fixture secrets only.
const SECRET = 'vault-test-password-0001';
const TOKEN = `mc_${'v'.repeat(43)}`;

describe('token vault', () => {
  it('round-trips a token and never embeds it in the ciphertext', async () => {
    const vault = await getTokenVault(SECRET);
    const sealed = await vault.seal(TOKEN, 'hash-1');
    expect(sealed.startsWith(`v1.${vault.keyId}.`)).toBe(true);
    expect(sealed).not.toContain(TOKEN.slice(3));
    expect(await vault.open(sealed, 'hash-1')).toBe(TOKEN);
    expect(sealedState(sealed, vault.keyId)).toBe('available');
  });

  it('uses a fresh IV per seal', async () => {
    const vault = await getTokenVault(SECRET);
    expect(await vault.seal(TOKEN, 'h')).not.toBe(await vault.seal(TOKEN, 'h'));
  });

  it('binds the ciphertext to its row through the AAD', async () => {
    const vault = await getTokenVault(SECRET);
    const sealed = await vault.seal(TOKEN, 'hash-1');
    // A ciphertext copied onto another row (another token hash) will not open.
    expect(await vault.open(sealed, 'hash-2')).toBeNull();
  });

  it('rejects tampering', async () => {
    const vault = await getTokenVault(SECRET);
    const sealed = await vault.seal(TOKEN, 'h');
    const parts = sealed.split('.');
    const flipped = parts[3][0] === 'A' ? 'B' : 'A';
    parts[3] = flipped + parts[3].slice(1);
    expect(await vault.open(parts.join('.'), 'h')).toBeNull();
    expect(await vault.open('garbage', 'h')).toBeNull();
  });

  it('reports key_changed for ciphertexts sealed under another password', async () => {
    const before = await getTokenVault(SECRET);
    const after = await getTokenVault('vault-test-password-0002');
    const sealed = await before.seal(TOKEN, 'h');
    expect(after.keyId).not.toBe(before.keyId);
    expect(await after.open(sealed, 'h')).toBeNull();
    expect(sealedState(sealed, after.keyId)).toBe('key_changed');
    expect(sealedState('', after.keyId)).toBe('missing');
  });

  it('derives the same key id for the same password (stable across isolates)', async () => {
    const a = await getTokenVault(SECRET);
    const sealed = await a.seal(TOKEN, 'h');
    // Bypass the per-isolate cache by filling it with other secrets.
    for (let i = 0; i < 6; i += 1) await getTokenVault(`filler-secret-${i}-padding`);
    const b = await getTokenVault(SECRET);
    expect(b).not.toBe(a);
    expect(b.keyId).toBe(a.keyId);
    expect(await b.open(sealed, 'h')).toBe(TOKEN);
  });
});
