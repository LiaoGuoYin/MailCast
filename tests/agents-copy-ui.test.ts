import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOKEN_KEY } from '../web/storage.js';

// Console UI for copying Agent Tokens and approving OAuth clients. The token
// values are fixtures; nothing here is a real credential.

const BODY = readFileSync('public/index.html', 'utf8')
  .match(/<body>([\s\S]*)<\/body>/)![1]
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');

const FAKE_TOKEN = `mc_${'T'.repeat(39)}abcd`;

function json(body: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));
}

function tokenSummary(overrides: Record<string, unknown>) {
  return {
    id: 1,
    name: 'Claude Code',
    kind: 'static',
    token_hint: 'mc_…abcd',
    copyable: true,
    scopes: ['mail:read'],
    prefixes: ['*'],
    allow_plus_tags: true,
    recipient_policy: 'allowlist',
    recipient_allowlist: [],
    send_limit_hour: 10,
    send_limit_day: 50,
    expires_at: null,
    revoked_at: null,
    last_used_at: null,
    last_used_ip: '',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    status: 'active',
    ...overrides,
  };
}

const TOKENS = [
  tokenSummary({ id: 1 }),
  tokenSummary({ id: 2, name: '旧 Token', copyable: false }),
  tokenSummary({ id: 3, name: 'ChatGPT', kind: 'oauth', copyable: false, token_hint: 'OAuth' }),
];

let tokenVault: 'ready' | 'missing' | 'invalid' = 'ready';
let tokens = TOKENS;

function mcpResponse() {
  return {
    token_vault: tokenVault,
    settings: { enabled: true, daily_send_limit: 30 },
    tokens,
    known_prefixes: ['github'],
    domains: { send_domain: 'mail.example.com', receive_domain: 'mail.example.com' },
    endpoint_path: '/mcp',
    usage: { instance_day_used: 0 },
  };
}

type PostHandler = (path: string, body: Record<string, unknown>) => Promise<Response>;

function stubFetch(onPost: PostHandler) {
  const fetchMock = vi.fn((url: string, options: RequestInit = {}) => {
    const path = String(url).split('?')[0];
    if (options.method === 'POST') return onPost(path, JSON.parse(String(options.body ?? '{}')));
    if (path === '/api/settings/mcp') return json(mcpResponse());
    return json({ data: [] });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const postPaths = (fetchMock: ReturnType<typeof stubFetch>) => fetchMock.mock.calls
  .filter(([, o]) => o?.method === 'POST')
  .map(([url]) => String(url));

function topModal(): HTMLElement {
  const overlays = document.querySelectorAll<HTMLElement>('#modal-root .modal-overlay');
  return overlays[overlays.length - 1];
}

function row(name: string): HTMLElement {
  return [...document.querySelectorAll<HTMLElement>('.mcp-token-row')]
    .find((el) => el.querySelector('strong')?.textContent === name)!;
}

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetModules();
  tokenVault = 'ready';
  tokens = TOKENS;
  localStorage.clear();
  localStorage.setItem(TOKEN_KEY, 'session');
  document.body.innerHTML = BODY;
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  // Most tests take the writeText path; one covers ClipboardItem, which Safari needs.
  vi.stubGlobal('ClipboardItem', undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  history.replaceState(null, '', '/');
});

describe('agent token list', () => {
  async function bootAgents(onPost: PostHandler) {
    const fetchMock = stubFetch(onPost);
    history.replaceState(null, '', '#agents');
    await import('../web/app.js');
    await vi.waitFor(() => expect(document.querySelectorAll('.mcp-token-row')).toHaveLength(tokens.length));
    return fetchMock;
  }

  it('offers copy only where it works and never puts a token in the list', async () => {
    await bootAgents(() => json({}));
    expect(row('Claude Code').querySelector('[data-copy-token]')).not.toBeNull();
    expect(row('Claude Code').querySelector('.mcp-token-note')).toBeNull();

    expect(row('旧 Token').querySelector('[data-copy-token]')).toBeNull();
    expect(row('旧 Token').querySelector('.mcp-token-note')?.textContent).toContain('这个 Token 继续有效');

    expect(row('ChatGPT').querySelector('[data-copy-token]')).toBeNull();
    expect(row('ChatGPT').querySelector('.mcp-token-note')).toBeNull();
    expect(row('ChatGPT').querySelector('[data-revoke-token]')?.textContent).toBe('断开');

    expect(document.querySelector<HTMLElement>('#mcp-vault-banner')?.hidden).toBe(true);
  });

  it('copies the full token through the reveal endpoint without revoking it', async () => {
    const fetchMock = await bootAgents((path) => (
      path === '/api/settings/mcp/tokens/1/reveal'
        ? json({ token: FAKE_TOKEN, item: TOKENS[0] })
        : json({ error: 'unexpected' }, 500)
    ));
    row('Claude Code').querySelector<HTMLButtonElement>('[data-copy-token]')!.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(FAKE_TOKEN));
    expect(postPaths(fetchMock)).toEqual(['/api/settings/mcp/tokens/1/reveal']);
  });

  it('starts the clipboard write inside the click, before the token arrives (Safari)', async () => {
    let respond = (_: Response) => {};
    await bootAgents(() => new Promise((resolve) => { respond = resolve; }));
    let copied: Promise<string> | undefined;
    vi.stubGlobal('ClipboardItem', class { constructor(readonly data: Record<string, Promise<string>>) {} });
    const write = vi.fn(async ([item]: { data: Record<string, Promise<string>> }[]) => {
      copied = item.data['text/plain'];
      await copied;
    });
    Object.defineProperty(navigator, 'clipboard', { value: { write, writeText }, configurable: true });
    row('Claude Code').querySelector<HTMLButtonElement>('[data-copy-token]')!.click();
    expect(write).toHaveBeenCalledTimes(1);
    respond(await json({ token: FAKE_TOKEN, item: TOKENS[0] }));
    expect(await copied).toBe(FAKE_TOKEN);
    await vi.waitFor(() => expect(document.querySelector('#toast-root .toast-success')).not.toBeNull());
    expect(writeText).not.toHaveBeenCalled();
  });

  it('reports a failed copy instead of claiming success', async () => {
    await bootAgents((path) => (
      path === '/api/settings/mcp/tokens/1/reveal'
        ? json({ token: FAKE_TOKEN, item: TOKENS[0] })
        : json({ error: 'unexpected' }, 500)
    ));
    writeText.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    // The legacy fallback is refused too.
    Object.defineProperty(document, 'execCommand', { value: vi.fn(() => false), configurable: true });
    row('Claude Code').querySelector<HTMLButtonElement>('[data-copy-token]')!.click();
    await vi.waitFor(() => expect(document.querySelector('#toast-root .toast-error')?.textContent).toContain('复制失败'));
    expect(document.querySelector('#toast-root .toast-success')).toBeNull();
    expect(document.querySelector('#toast-root')?.innerHTML).not.toContain(FAKE_TOKEN);
  });

  it('falls back to execCommand when the async clipboard is refused', async () => {
    await bootAgents(() => json({}));
    writeText.mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    document.querySelector<HTMLButtonElement>('#mcp-copy-endpoint')!.click();
    await vi.waitFor(() => expect(document.querySelector('#toast-root .toast-success')?.textContent).toContain('已复制'));
    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  for (const [state, text] of [['missing', '未配置 TOKEN_VAULT_KEY'], ['invalid', 'TOKEN_VAULT_KEY 无效']] as const) {
    it(`explains a ${state} TOKEN_VAULT_KEY`, async () => {
      tokenVault = state;
      await bootAgents(() => json({}));
      const banner = document.querySelector<HTMLElement>('#mcp-vault-banner')!;
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain(text);
      expect(banner.textContent).toContain('现有 Token 不受影响');
    });
  }
});

describe('OAuth consent page', () => {
  const QUERY = 'client_id=client-1&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fcb&response_type=code&state=s1';
  const PREVIEW = {
    client: {
      client_name: 'ChatGPT',
      redirect_host: 'chatgpt.com',
    },
    requested_scopes: ['mail:read'],
    scopes_requested: true,
    resource: 'https://mail.example.com/mcp',
    mcp_enabled: true,
  };

  async function bootConsent(onPost: PostHandler) {
    const fetchMock = stubFetch(onPost);
    history.replaceState(null, '', `/oauth/consent?${QUERY}`);
    const assign = vi.fn();
    // happy-dom's Location is not reconfigurable per method, so intercept the
    // navigation at the prototype it delegates to.
    vi.spyOn(window.location, 'assign').mockImplementation(assign);
    await import('../web/app.js');
    await vi.waitFor(() => expect(document.querySelector('#mcp-oauth-consent-form')).not.toBeNull());
    return { fetchMock, assign };
  }

  it('labels the self-registered client name as unverified and shows only the requested scopes', async () => {
    await bootConsent((path) => (path.endsWith('/preview') ? json(PREVIEW) : json({}, 500)));
    const modal = topModal();
    expect(modal.textContent).toContain('ChatGPT');
    expect(modal.textContent).toContain('名称未经验证');
    expect(modal.textContent).toContain('chatgpt.com');
    expect(document.activeElement?.id).toBe('mcp-token-name');
    const send = modal.querySelector<HTMLInputElement>('#mcp-scope-send');
    expect(send?.disabled).toBe(true);
    expect(modal.querySelector<HTMLInputElement>('#mcp-scope-read')?.disabled).toBe(false);
  });

  it('escapes the client name, which anyone can register', async () => {
    const client = { client_name: '<img src=x onerror=alert(1)>"><b>x</b>', redirect_host: 'chatgpt.com' };
    await bootConsent((path) => (path.endsWith('/preview') ? json({ ...PREVIEW, client }) : json({}, 500)));
    expect(topModal().querySelector('img, b')).toBeNull();
    expect(topModal().querySelector('.mcp-consent-client strong')?.textContent).toBe(client.client_name);
    expect(topModal().querySelector<HTMLInputElement>('#mcp-token-name')?.value).toBe(client.client_name.slice(0, 60));
  });

  it('says so when the client requested no scope', async () => {
    await bootConsent((path) => (path.endsWith('/preview')
      ? json({ ...PREVIEW, requested_scopes: ['mail:read', 'mail:send'], scopes_requested: false })
      : json({}, 500)));
    expect(topModal().textContent).toContain('未指定，由你在下方选择');
  });

  it('approves with the original query and the chosen policy, then hands control back to the client', async () => {
    const bodies: Record<string, unknown>[] = [];
    const { assign } = await bootConsent((path, body) => {
      if (path.endsWith('/preview')) return json(PREVIEW);
      bodies.push(body);
      return json({ redirect_to: 'https://chatgpt.com/cb?code=code-1&state=s1&iss=https%3A%2F%2Fmail.example.com' });
    });
    topModal().querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    expect(bodies[0].query).toBe(QUERY);
    expect((bodies[0].policy as { scopes: string[]; name: string }).scopes).toEqual(['mail:read']);
    expect((bodies[0].policy as { name: string }).name).toBe('ChatGPT');
    expect(String(assign.mock.calls[0][0])).toContain('code=code-1');
    expect(window.location.pathname).toBe('/');
  });

  it('deny posts the decision and leaves the consent URL', async () => {
    const posted: string[] = [];
    const { assign } = await bootConsent((path) => {
      if (path.endsWith('/preview')) return json(PREVIEW);
      posted.push(path);
      return json({ redirect_to: 'https://chatgpt.com/cb?error=access_denied&state=s1' });
    });
    topModal().querySelector<HTMLButtonElement>('[data-act="deny"]')!.click();
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    expect(posted).toEqual(['/api/settings/mcp/oauth/deny']);
    expect(window.location.pathname).toBe('/');
  });

  it('shows an error modal for an invalid request and never redirects', async () => {
    stubFetch((path) => (path.endsWith('/preview') ? json({ error: 'redirect_uri 未在客户端注册信息中' }, 400) : json({}, 500)));
    history.replaceState(null, '', `/oauth/consent?${QUERY}`);
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {});
    await import('../web/app.js');
    await vi.waitFor(() => expect(topModal()?.textContent).toContain('授权请求无效'));
    expect(topModal().textContent).toContain('redirect_uri 未在客户端注册信息中');
    expect(assign).not.toHaveBeenCalled();
  });
});
