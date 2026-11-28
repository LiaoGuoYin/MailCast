import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  parseEmail: vi.fn(),
  sendTgNotification: vi.fn(),
  analyzeEmailWithAI: vi.fn(),
  getAiConfig: vi.fn(),
  getEmailDeliveryConfig: vi.fn(),
  getEmailSenderAddress: vi.fn(),
}));

vi.mock('../src/email/parser', () => ({ parseEmail: mocks.parseEmail }));
vi.mock('../src/telegram/notify', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/telegram/notify')>(),
  sendTgNotification: mocks.sendTgNotification,
}));
vi.mock('../src/ai/extract', () => ({ analyzeEmailWithAI: mocks.analyzeEmailWithAI }));
vi.mock('../src/settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/settings')>(),
  getAiConfig: mocks.getAiConfig,
  getEmailDeliveryConfig: mocks.getEmailDeliveryConfig,
  getEmailSenderAddress: mocks.getEmailSenderAddress,
}));

import { handleEmail } from '../src/email/handler';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.parseEmail.mockResolvedValue({
    from_addr: 'sender@example.com',
    envelope_from: 'bounce@example.com',
    to_addr: 'alerts@example.com',
    to_prefix: 'alerts',
    subject: 'Build result',
    text_body: 'Build body',
    html_body: '<p>Build body</p>',
    body_truncated: 0,
    raw_body: 'Subject: Build result\r\n\r\nBuild body',
    raw_truncated: 0,
  });
  mocks.getAiConfig.mockResolvedValue({ provider: 'none' });
  mocks.getEmailDeliveryConfig.mockResolvedValue({
    provider: 'cloudflare',
    resend_api_key: '',
  });
  mocks.getEmailSenderAddress.mockResolvedValue('forwarder@example.com');
  mocks.analyzeEmailWithAI.mockResolvedValue({ code: null, summary: null });
  mocks.sendTgNotification.mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('incoming email downstream tracking', () => {
  it('records automatic email and Telegram outcomes against the inbox message', async () => {
    const statements: Array<{ query: string; args: unknown[] }> = [];
    let nextDownstreamId = 40;
    const db = {
      prepare: vi.fn((query: string) => ({
        bind: (...args: unknown[]) => {
          statements.push({ query, args });
          return {
            all: vi.fn().mockResolvedValue(query.includes('forward_rules')
              ? { results: [{ id: 3, prefix: 'alerts', target_email: 'next@example.com' }] }
              : query.includes('bark_rules') ? { results: [] } : { results: [{
                id: 8,
                prefix: 'alerts',
                chat_id: '-100123',
                bot_id: 5,
                bot_name: '验证码通知',
                bot_token: 'stored-bot-token',
              }] }),
            run: vi.fn().mockImplementation(async () => {
              if (query.includes('INSERT INTO emails\n')) {
                return { meta: { last_row_id: 12, changes: 1 } };
              }
              if (query.includes('INSERT INTO email_downstreams')) {
                return { meta: { last_row_id: ++nextDownstreamId, changes: 1 } };
              }
              return { meta: { last_row_id: 0, changes: 1 } };
            }),
          };
        },
      })),
    };
    const send = vi.fn().mockRejectedValue(Object.assign(new Error('mailbox unavailable'), {
        code: 'TEMPORARY_FAILURE',
      }));
    const message = { forward: vi.fn() };
    const background: Promise<unknown>[] = [];
    const ctx = { waitUntil: vi.fn((promise: Promise<unknown>) => background.push(promise)) };

    await handleEmail(message as never, { DB: db, EMAIL: { send } } as never, ctx as never);
    await Promise.all(background);

    const emailInsert = statements.find(({ query }) => query.includes('INSERT INTO emails\n'));
    expect(emailInsert?.args.slice(0, 2)).toEqual(['sender@example.com', 'bounce@example.com']);

    const downstreamInserts = statements.filter(({ query }) => query.includes('INSERT INTO email_downstreams'));
    expect(downstreamInserts.map(({ args }) => args.slice(0, 7))).toEqual([
      [12, 'forward', 'rule', 3, 'next@example.com', null, ''],
      [12, 'telegram', 'rule', 8, '-100123', 5, '验证码通知'],
    ]);

    const outcomes = statements
      .filter(({ query }) => query.includes('UPDATE email_downstreams'))
      .map(({ args }) => [args[0], args[3], args[4]]);
    expect(outcomes).toHaveLength(2);
    expect(outcomes).toEqual(expect.arrayContaining([
      ['failed', 41, 1],
      ['success', 42, 1],
    ]));
    expect(statements.some(({ query, args }) => (
      query.includes('UPDATE emails SET downstream_recorded = 1') && args[0] === 12
    ))).toBe(true);
    expect(message.forward).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      from: { email: 'forwarder@example.com', name: 'MailCast' },
      to: 'next@example.com',
    }));
    expect(mocks.sendTgNotification).toHaveBeenCalledWith('stored-bot-token', '-100123', {
      from: 'sender@example.com',
      to: 'alerts@example.com',
      subject: 'Build result',
      body: 'Build body',
      code: null,
      summary: null,
    });
  });

  it('skips downstream rules when X-MailCast-Forwarded matches own identity, but ignores external spoofing', async () => {
    mocks.parseEmail.mockResolvedValueOnce({
      from_addr: 'forwarder@example.com',
      envelope_from: 'forwarder@example.com',
      to_addr: 'alerts@example.com',
      to_prefix: 'alerts',
      subject: 'Fwd: Loop',
      text_body: 'Body',
      html_body: '',
      body_truncated: 0,
      raw_body: '',
      raw_truncated: 0,
      has_mailcast_forwarded_header: true,
      is_auto_submitted: false,
    });

    const queries: string[] = [];
    const db = {
      prepare: vi.fn((query: string) => {
        queries.push(query);
        return {
          bind: () => ({
            first: vi.fn().mockResolvedValue(null),
            run: vi.fn().mockResolvedValue({ meta: { last_row_id: 99, changes: 1 } }),
            all: vi.fn().mockResolvedValue({ results: [] }),
          }),
        };
      }),
    };
    const ctx = { waitUntil: vi.fn() };
    await handleEmail({ forward: vi.fn() } as never, { DB: db } as never, ctx as never);

    expect(queries.some((q) => q.includes('INSERT INTO email_downstreams'))).toBe(false);
    expect(ctx.waitUntil).not.toHaveBeenCalled();

    // External sender spoofing X-MailCast-Forwarded must NOT bypass Telegram alerts
    mocks.parseEmail.mockResolvedValueOnce({
      from_addr: 'attacker@evil.org',
      envelope_from: 'attacker@evil.org',
      to_addr: 'alerts@example.com',
      to_prefix: 'alerts',
      subject: 'Spoofed header',
      text_body: 'Important security notice',
      html_body: '',
      body_truncated: 0,
      raw_body: '',
      raw_truncated: 0,
      has_mailcast_forwarded_header: true,
      is_auto_submitted: false,
    });
    const spoofQueries: string[] = [];
    const spoofDb = {
      prepare: vi.fn((query: string) => {
        spoofQueries.push(query);
        return {
          bind: () => ({
            first: vi.fn().mockResolvedValue(null),
            run: vi.fn().mockResolvedValue({ meta: { last_row_id: 100, changes: 1 } }),
            all: vi.fn().mockResolvedValue(query.includes('tg_rules')
              ? { results: [{ id: 8, prefix: 'alerts', chat_id: '-100123', bot_id: 5, bot_name: 'Bot', bot_token: 'tok' }] }
              : { results: [] }),
          }),
        };
      }),
    };
    const spoofBg: Promise<unknown>[] = [];
    await handleEmail(
      { forward: vi.fn() } as never,
      { DB: spoofDb } as never,
      { waitUntil: (p: Promise<unknown>) => spoofBg.push(p) } as never,
    );
    await Promise.all(spoofBg);
    expect(spoofQueries.some((q) => q.includes('INSERT INTO email_downstreams'))).toBe(true);
    expect(mocks.sendTgNotification).toHaveBeenCalledOnce();
  });

  it('falls back to emergency forward address if D1 storage is completely unavailable', async () => {
    const db = {
      prepare: vi.fn(() => ({
        bind: () => ({
          run: vi.fn().mockRejectedValue(new Error('D1 quota exceeded')),
        }),
      })),
    };
    const forward = vi.fn().mockResolvedValue(undefined);
    const ctx = { waitUntil: vi.fn() };

    await handleEmail(
      { forward } as never,
      { DB: db, FALLBACK_EMAIL_ADDRESS: 'emergency@example.net' } as never,
      ctx as never,
    );
    expect(forward).toHaveBeenCalledWith('emergency@example.net');
  });
});
