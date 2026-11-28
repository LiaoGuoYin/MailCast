const WINDOW_MS = 15 * 60 * 1000;
const GLOBAL_WINDOW_MS = 5 * 60 * 1000;
const MAX_IP_FAILURES = 5;
const MAX_LOCAL_FAILURES = 8;
const MAX_GLOBAL_FAILURES = 50;

interface AttemptBucket {
  timestamps: number[];
}

const ipBuckets = new Map<string, AttemptBucket>();
let globalFailures: number[] = [];

function pruneTimestamps(timestamps: number[], cutoff: number): number[] {
  let firstValid = 0;
  while (firstValid < timestamps.length && timestamps[firstValid] <= cutoff) {
    firstValid += 1;
  }
  return firstValid > 0 ? timestamps.slice(firstValid) : timestamps;
}

function pruneIpMap(now: number): void {
  if (ipBuckets.size < 200) return;
  const cutoff = now - WINDOW_MS;
  for (const [key, bucket] of ipBuckets.entries()) {
    const pruned = pruneTimestamps(bucket.timestamps, cutoff);
    if (pruned.length === 0) ipBuckets.delete(key);
    else bucket.timestamps = pruned;
  }
}

export interface LoginRateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export async function checkLoginRateLimit(
  db: D1Database,
  ipAddress: string,
  now = Date.now(),
): Promise<LoginRateLimitResult> {
  globalFailures = pruneTimestamps(globalFailures, now - GLOBAL_WINDOW_MS);
  if (globalFailures.length >= MAX_GLOBAL_FAILURES) {
    const oldest = globalFailures[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + GLOBAL_WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  const key = ipAddress || '__local__';
  const maxFailures = ipAddress ? MAX_IP_FAILURES : MAX_LOCAL_FAILURES;
  const cutoff = now - WINDOW_MS;
  const bucket = ipBuckets.get(key);
  const recentMemory = bucket ? pruneTimestamps(bucket.timestamps, cutoff) : [];
  if (bucket) {
    if (recentMemory.length === 0) ipBuckets.delete(key);
    else bucket.timestamps = recentMemory;
  }

  if (recentMemory.length >= maxFailures) {
    const oldest = recentMemory[0] ?? now;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  // Cross-isolate check via D1 audit_logs when a real client IP is present.
  if (ipAddress) {
    try {
      const cutoffIso = new Date(cutoff).toISOString();
      const row = await db.prepare(`
        SELECT COUNT(*) AS count
        FROM audit_logs
        WHERE category = 'auth'
          AND action = 'auth.login'
          AND status = 'failed'
          AND ip_address = ?
          AND created_at >= ?
      `).bind(ipAddress, cutoffIso).first<{ count: number }>();
      if ((row?.count ?? 0) >= maxFailures) {
        return { allowed: false, retryAfterSeconds: Math.ceil(WINDOW_MS / 1000) };
      }
    } catch {
      // Fall back to in-memory isolate protection if D1 is unavailable or mocked minimally.
    }
  }

  return { allowed: true, retryAfterSeconds: 0 };
}

export function recordLoginFailure(ipAddress: string, now = Date.now()): void {
  pruneIpMap(now);
  globalFailures = pruneTimestamps(globalFailures, now - GLOBAL_WINDOW_MS);
  globalFailures.push(now);

  const key = ipAddress || '__local__';
  const cutoff = now - WINDOW_MS;
  const existing = ipBuckets.get(key);
  const timestamps = existing ? pruneTimestamps(existing.timestamps, cutoff) : [];
  timestamps.push(now);
  ipBuckets.set(key, { timestamps });
}

export function clearLoginFailures(ipAddress: string): void {
  ipBuckets.delete(ipAddress || '__local__');
}

export function resetLoginRateLimitsForTests(): void {
  ipBuckets.clear();
  globalFailures = [];
}
