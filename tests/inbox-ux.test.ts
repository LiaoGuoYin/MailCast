import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BLOCK_REMOTE_CONTENT_KEY, TOKEN_KEY } from '../web/storage.js';

const BODY = readFileSync('public/index.html', 'utf8')
  .match(/<body>([\s\S]*)<\/body>/)![1]
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');

function json(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));
}

describe('console UX, sent page actions, rule test, settings, and accessibility', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem(TOKEN_KEY, 'test-session-token');
    document.body.innerHTML = BODY;
  });

  afterEach(() => {
    vi.stubGlobal('fetch', () => new Promise(() => {}));
    history.replaceState(null, '', '/');
  });

  it('ships valid PWA manifest and SVG app icon linked from index.html', () => {
    expect(existsSync('public/manifest.webmanifest')).toBe(true);
    expect(existsSync('public/icon.svg')).toBe(true);
    const manifest = JSON.parse(readFileSync('public/manifest.webmanifest', 'utf8'));
    expect(manifest.name).toBe('MailCast');
    expect(manifest.display).toBe('standalone');
    const html = readFileSync('public/index.html', 'utf8');
    expect(html).toContain('href="/manifest.webmanifest"');
    expect(html).toContain('href="/icon.svg"');
  });

  it('supports q + prefix: search, AI summary, attachment chips, privacy banner, unread toggle, and batch delete', async () => {
    localStorage.setItem(BLOCK_REMOTE_CONTENT_KEY, '1');
    const fetchMock = vi.fn((url: string, options: RequestInit = {}) => {
      const path = String(url);
      if (path.startsWith('/api/emails?')) {
        return json({
          data: [
            {
              id: 21,
              from_addr: 'billing@stripe.com',
              to_addr: 'pay@example.com',
              to_prefix: 'pay',
              subject: 'Invoice #9921',
              snippet: 'Your monthly receipt is attached.',
              ai_code: 'AB12-CD34',
              attachment_count: 1,
              is_read: true,
              created_at: '2026-11-28T01:00:00Z',
            },
            {
              id: 22,
              from_addr: 'alerts@github.com',
              to_addr: 'github@example.com',
              to_prefix: 'github',
              subject: 'Build failed',
              snippet: 'Workflow CI failed on main',
              is_read: false,
              created_at: '2026-11-28T01:05:00Z',
            },
          ],
          total: 2,
          unread_count: 1,
          page: 1,
          limit: 20,
        });
      }
      if (path === '/api/emails/21') {
        return json({
          id: 21,
          from_addr: 'billing@stripe.com',
          envelope_from: 'billing@stripe.com',
          reply_to_addr: 'billing@stripe.com',
          to_addr: 'pay@example.com',
          to_prefix: 'pay',
          subject: 'Invoice #9921',
          text_body: 'Your monthly receipt is attached.',
          html_body: '<p>Receipt <img src="https://cdn.stripe.com/banner.png" width="300" height="80"></p>',
          body_truncated: false,
          raw_body: 'From: billing@stripe.com\r\nSubject: Invoice #9921\r\n\r\nReceipt',
          raw_truncated: false,
          downstream_recorded: true,
          is_read: true,
          ai_code: 'AB12-CD34',
          ai_summary: 'Stripe 账单收据已生成，金额 $20.00。',
          attachment_count: 1,
          attachments: [{ filename: 'invoice-9921.pdf', mime_type: 'application/pdf', size: 24576, disposition: 'attachment' }],
          created_at: '2026-11-28T01:00:00Z',
          replies: [],
        });
      }
      if (path === '/api/emails/21/downstreams') {
        return json({ tracked: true, data: [] });
      }
      if (path === '/api/emails/21/read' && options.method === 'PATCH') {
        return json({ success: true, is_read: false, unread_count: 2 });
      }
      if (path === '/api/emails/mark-all-read' && options.method === 'POST') {
        return json({ success: true, updated: 2, unread_count: 0 });
      }
      if (path === '/api/emails/batch-delete' && options.method === 'POST') {
        return json({ success: true, deleted: 2, unread_count: 0 });
      }
      if (path === '/api/setup') {
        return json({ receiving: { done: true, domain: 'example.com' }, rules: { done: true, count: 1 }, sending: { done: true, required: false, provider: 'resend' }, complete: true });
      }
      return json({ data: [] });
    });
    vi.stubGlobal('fetch', fetchMock);

    await import('../web/app.js');
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.mail-row')).toHaveLength(2);
    });

    // AI code chip & attachment count badge render on the list row
    const row21 = document.querySelector('.mail-row[data-id="21"]')!;
    expect(row21.querySelector('.code-chip')?.textContent).toContain('AB12-CD34');
    expect(row21.querySelector('.mail-attachment-badge')?.textContent).toContain('1');

    // Open detail and verify AI summary, attachment chip, privacy banner, and unread toggle
    (row21 as HTMLElement).click();
    await vi.waitFor(() => {
      expect(document.querySelector('.reader-ai-summary')).not.toBeNull();
    });
    expect(document.querySelector('.reader-ai-summary')?.textContent).toContain('Stripe 账单收据已生成');
    expect(document.querySelector('.reader-attachments')?.textContent).toContain('invoice-9921.pdf');

    const banner = document.querySelector<HTMLElement>('[data-privacy-banner]')!;
    expect(banner).not.toBeNull();
    expect(banner.hidden).toBe(false);
    document.querySelector<HTMLElement>('[data-act="allow-remote-once"]')!.click();
    expect(banner.hidden).toBe(true);
    // "allow once" must keep the saved preference blocked for future emails
    expect(localStorage.getItem(BLOCK_REMOTE_CONTENT_KEY)).toBe('1');

    document.querySelector<HTMLElement>('[data-act="toggle-read"]')!.click();
    await vi.waitFor(() => {
      expect(document.querySelector('#inbox-unread-count')?.textContent).toBe('2');
    });
    expect(fetchMock.mock.calls.some(([u, o]) => u === '/api/emails/21/read' && o?.method === 'PATCH')).toBe(true);

    // Search with prefix:pay receipt
    const searchInput = document.querySelector<HTMLInputElement>('#email-search')!;
    searchInput.value = 'prefix:pay receipt';
    searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('prefix=pay') && String(u).includes('q=receipt'))).toBe(true);
    });

    // Batch select & batch delete
    document.querySelector<HTMLElement>('#emails-batch-toggle')!.click();
    expect(document.querySelector<HTMLElement>('#emails-batch-bar')!.hidden).toBe(false);
    const selectAll = document.querySelector<HTMLInputElement>('#emails-select-all')!;
    selectAll.checked = true;
    selectAll.dispatchEvent(new Event('change'));
    expect(document.querySelector('#emails-selected-count')?.textContent).toBe('已选 2 封');

    document.querySelector<HTMLElement>('#emails-batch-delete')!.click();
    await vi.waitFor(() => {
      expect(document.querySelector('#modal-root [data-act="ok"]')).not.toBeNull();
    });
    document.querySelector<HTMLElement>('#modal-root [data-act="ok"]')!.click();
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(([u, o]) => u === '/api/emails/batch-delete' && o?.method === 'POST');
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]?.body))).toEqual({ ids: [21, 22] });
    });
  });

  it('re-edits and deletes records from the standalone Sent page', async () => {
    const record = {
      id: 5,
      from_prefix: 'hello',
      from_addr: 'hello@mail.example.com',
      to_addr: 'alice@example.org',
      reply_to: 'hello@example.com',
      subject: 'Project update',
      text_body: 'Here is the status update.',
      reply_to_email_id: null,
      provider: 'resend',
      provider_message_id: 're_abc',
      status: 'success',
      error: '',
      created_at: '2026-11-28T02:00:00Z',
      agent_token_id: null,
      agent_token_name: null,
    };
    const fetchMock = vi.fn((url: string, options: RequestInit = {}) => {
      const path = String(url);
      if (path === '/api/outbound/sent/5' && options.method === 'DELETE') {
        return json({ ok: true });
      }
      if (path.startsWith('/api/outbound/sent?')) {
        return json({ prefixes: ['hello'], data: [record], has_more: false, next_before_id: null });
      }
      if (path === '/api/outbound/context') {
        return json({
          configured: true,
          provider: 'resend',
          send_domain: 'mail.example.com',
          receive_domain: 'example.com',
          prefixes: ['hello'],
        });
      }
      return json({ data: [], total: 0, unread_count: 0, page: 1, limit: 20 });
    });
    vi.stubGlobal('fetch', fetchMock);

    history.replaceState(null, '', '/#sent');
    await import('../web/app.js');

    await vi.waitFor(() => {
      expect(document.querySelector('[data-recompose-sent="5"]')).not.toBeNull();
    });
    // The inbox list no longer hosts a sent mode; Sent is its own page.
    expect(document.querySelector('[data-mailbox-mode]')).toBeNull();

    document.querySelector<HTMLElement>('[data-recompose-sent="5"]')!.click();
    expect(document.querySelector<HTMLInputElement>('#compose-prefix')?.value).toBe('hello');
    expect(document.querySelector<HTMLInputElement>('#compose-to')?.value).toBe('alice@example.org');
    expect(document.querySelector<HTMLInputElement>('#compose-subject')?.value).toBe('Project update');
    expect(document.querySelector<HTMLTextAreaElement>('#compose-text')?.value).toBe('Here is the status update.');
    document.querySelector<HTMLElement>('#modal-root [data-act="close"], #modal-root [data-act="cancel"]')?.click();

    document.querySelector<HTMLElement>('[data-delete-sent="5"]')!.click();
    await vi.waitFor(() => {
      expect(document.querySelector('#modal-root [data-act="ok"]')).not.toBeNull();
    });
    document.querySelector<HTMLElement>('#modal-root [data-act="ok"]')!.click();
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(([u, o]) => u === '/api/outbound/sent/5' && o?.method === 'DELETE');
      expect(call).toBeDefined();
    });
  });

  it('triggers forward rule test, saves routing & retention settings, and restores modal focus on close', async () => {
    const fetchMock = vi.fn((url: string, options: RequestInit = {}) => {
      const path = String(url).split('?')[0];
      if (path === '/api/rules/forward' && !options.method) {
        return json([{ id: 1, prefix: 'github', destination_id: 1, destination_name: 'Personal', target_email: 'me@icloud.com', enabled: 1 }]);
      }
      if (path === '/api/rules/forward/1/test' && options.method === 'POST') {
        return json({ success: true, target_email: 'me@icloud.com' });
      }
      if (path === '/api/rules/tg' || path === '/api/rules/bark') return json([]);
      if (path === '/api/rules/activity') return json({ deliveries: [], prefixes: [] });
      if (path === '/api/settings' && !options.method) {
        return json({
          mail_domain: 'example.com',
          ai: { provider: 'none', model: '', base_url: '', api_key_configured: false, api_key_hint: '' },
          email_sender: { configured_address: '', environment_address: '', source: 'automatic', provider: 'resend', resend_configured: true, resend_key_hint: '••••1234', binding_configured: false },
          routing: { receiving_domain: 'example.com', wildcard_mode: 'always', retention_days: 90, last_test_sent_at: '2026-11-28T00:00:00Z' },
          storage: { email_count: 42, sent_count: 8, approx_bytes: 2 * 1024 * 1024 },
          active_sessions: 2,
        });
      }
      if (path === '/api/settings/routing' && options.method === 'PUT') {
        return json({ success: true });
      }
      return json({ data: [] });
    });
    vi.stubGlobal('fetch', fetchMock);

    history.replaceState(null, '', '#rules');
    await import('../web/app.js');
    await vi.waitFor(() => {
      expect(document.querySelector('[data-route-toggle="github"]')).not.toBeNull();
    });

    // Forward rule test button is present and posts to /api/rules/forward/1/test
    document.querySelector<HTMLElement>('[data-route-toggle="github"]')!.click();
    const forwardTestBtn = document.querySelector<HTMLButtonElement>('[data-test="forward:1"]');
    expect(forwardTestBtn).not.toBeNull();
    forwardTestBtn!.click();
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.some(([u, o]) => u === '/api/rules/forward/1/test' && o?.method === 'POST')).toBe(true);
    });

    // Modal links aria-labelledby and restores focus to trigger on Escape
    const shortcutsBtn = document.querySelector<HTMLButtonElement>('#shortcuts-btn')!;
    shortcutsBtn.focus();
    shortcutsBtn.click();
    const dialog = document.querySelector<HTMLElement>('#modal-root .modal[role="dialog"]')!;
    expect(dialog.getAttribute('aria-labelledby')).toBeTruthy();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(shortcutsBtn);

    // Settings routing & retention form populates storage overview and submits PUT /api/settings/routing
    document.querySelector<HTMLElement>('[data-tab="settings"]')!.click();
    await vi.waitFor(() => {
      expect(document.querySelector('#storage-overview-help')?.textContent).toContain('42 封收件');
    });
    expect(document.querySelector('#storage-overview-help')?.textContent).toContain('2.0 MB');
    expect(document.querySelector<HTMLSelectElement>('#retention-days')?.value).toBe('90');

    document.querySelector<HTMLSelectElement>('#wildcard-mode')!.value = 'fallback';
    document.querySelector<HTMLFormElement>('#routing-settings-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => {
      const putCall = fetchMock.mock.calls.find(([u, o]) => u === '/api/settings/routing' && o?.method === 'PUT');
      expect(putCall).toBeDefined();
      expect(JSON.parse(String(putCall![1]?.body))).toEqual({
        receiving_domain: 'example.com',
        wildcard_mode: 'fallback',
        retention_days: 90,
      });
    });
  });
});
