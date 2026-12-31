// The part of Workers KV that the OAuth library uses, kept in memory. Unlike
// real KV it is strongly consistent, so tests of single-use codes race requests
// or restore a consumed record instead of relying on a stale read.
export class MemoryKV {
  readonly store = new Map<string, { value: string; expiresAt: number; metadata?: unknown }>();

  async get(key: string, options?: 'json' | { type?: string }) {
    const item = this.store.get(key);
    if (!item || item.expiresAt <= Date.now()) return null;
    const type = typeof options === 'string' ? options : options?.type;
    return type === 'json' ? JSON.parse(item.value) : item.value;
  }

  async put(key: string, value: string, options: { expirationTtl?: number; expiration?: number; metadata?: unknown } = {}) {
    const expiresAt = options.expirationTtl
      ? Date.now() + options.expirationTtl * 1000
      : (options.expiration ?? Infinity) * 1000;
    this.store.set(key, { value, expiresAt, metadata: options.metadata });
  }

  async delete(key: string) {
    this.store.delete(key);
  }

  async list({ prefix = '' }: { prefix?: string } = {}) {
    const keys = [...this.store].filter(([name]) => name.startsWith(prefix))
      .map(([name, { metadata }]) => ({ name, metadata }));
    return { keys, list_complete: true };
  }
}
