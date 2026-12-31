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
    copy_state: 'available',
    oauth_connected: false,
    oauth_client_name: '',
    oauth_redirect_host: '',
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
  tokenSummary({ id: 2, name: '旧 Token', copy_state: 'legacy' }),
  tokenSummary({ id: 3, name: 'ChatGPT', kind: 'oauth', copy_state: 'oauth', oauth_connected: true, token_hint: 'OAuth', oauth_client_name: 'ChatGPT', oauth_redirect_host: 'chatgpt.com' }),
  tokenSummary({ id: 4, name: '换过密钥', copy_state: 'key_changed' }),
  tokenSummary({ id: 5, name: '断线 OAuth', kind: 'oauth', copy_state: 'oauth', oauth_connected: false, token_hint: 'OAuth', oauth_redirect_host: 'chatgpt.com' }),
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
  // Exercise the writeText path; ClipboardItem is covered by browsers.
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

  it('shows copy actions per copy state without exposing any token in the list', async () => {
    await bootAgents(() => json({}));
    const available = row('Claude Code');
    expect(available.querySelector('[data-copy-token]')).not.toBeNull();
    expect(available.querySelector('[data-config-token]')).not.toBeNull();
    expect(available.querySelector('[data-reissue-token]')).toBeNull();

    const legacy = row('旧 Token');
    expect(legacy.querySelector('[data-copy-token]')).toBeNull();
    expect(legacy.querySelector('[data-reissue-token]')?.textContent).toContain('生成可复制的新 Token');
    expect(legacy.querySelector('.mcp-token-note')?.textContent).toContain('原 Token 继续有效');

    expect(row('换过密钥').querySelector('.mcp-token-note')?.textContent).toContain('TOKEN_VAULT_KEY 更换');

    const oauth = row('ChatGPT');
    expect(oauth.querySelector('.mcp-tag.is-oauth')).not.toBeNull();
    expect(oauth.querySelector('[data-copy-token]')).toBeNull();
    expect(oauth.querySelector('[data-revoke-token]')?.textContent).toBe('断开');
    expect(oauth.textContent).toContain('chatgpt.com');
    expect(oauth.textContent).not.toContain('需重新连接');
    expect(row('断线 OAuth').textContent).toContain('需重新连接');
    expect(document.querySelector<HTMLElement>('#mcp-vault-banner')?.hidden).toBe(true);

    expect(document.querySelector('#mcp-tokens-list')?.innerHTML).not.toContain(FAKE_TOKEN);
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

  for (const [state, text] of [['missing', '未配置 TOKEN_VAULT_KEY'], ['invalid', 'TOKEN_VAULT_KEY 格式无效']] as const) {
    it(`explains a ${state} TOKEN_VAULT_KEY and offers no copy or reissue`, async () => {
      tokenVault = state;
      tokens = [tokenSummary({ id: 1, copy_state: 'vault_disabled' })];
      await bootAgents(() => json({}));
      const banner = document.querySelector<HTMLElement>('#mcp-vault-banner')!;
      expect(banner.hidden).toBe(false);
      expect(banner.textContent).toContain(text);
      const only = row('Claude Code');
      expect(only.querySelector('[data-copy-token]')).toBeNull();
      expect(only.querySelector('[data-reissue-token]')).toBeNull();
      expect(only.querySelector('[data-revoke-token]')).not.toBeNull();
      expect(only.querySelector('.mcp-token-note')?.textContent).toContain('Token 本身仍然有效');
    });
  }

  it('opens the config modal masked, reveals on demand, and copies the real config', async () => {
    await bootAgents(() => json({ token: FAKE_TOKEN, item: TOKENS[0] }));
    row('Claude Code').querySelector<HTMLButtonElement>('[data-config-token]')!.click();
    await vi.waitFor(() => expect(topModal()?.querySelector('[data-secret-value]')).toBeTruthy());

    const modal = topModal();
    const value = modal.querySelector('[data-secret-value]')!;
    expect(value.textContent).not.toBe(FAKE_TOKEN);
    expect(value.textContent).toMatch(/^mc_•+abcd$/);
    expect(modal.querySelector('.mcp-snippet-code')?.textContent).not.toContain(FAKE_TOKEN);

    const toggle = modal.querySelector<HTMLButtonElement>('[data-secret-toggle]')!;
    toggle.click();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(value.textContent).toBe(FAKE_TOKEN);
    expect(modal.querySelector('.mcp-snippet-code')?.textContent).toContain(FAKE_TOKEN);
    toggle.click();
    expect(value.textContent).not.toBe(FAKE_TOKEN);

    // Copy always takes the full value, masked or not.
    modal.querySelector<HTMLButtonElement>('[data-snippet-copy]')!.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(String(writeText.mock.calls[0][0])).toContain(`Bearer ${FAKE_TOKEN}`);
  });

  it('reissues a legacy token after confirming, and says the original stays valid', async () => {
    const fetchMock = await bootAgents((path) => (
      path === '/api/settings/mcp/tokens/2/reissue'
        ? json({ token: FAKE_TOKEN, item: tokenSummary({ id: 5, name: '旧 Token' }) }, 201)
        : json({ error: 'unexpected' }, 500)
    ));
    row('旧 Token').querySelector<HTMLButtonElement>('[data-reissue-token]')!.click();
    await vi.waitFor(() => expect(topModal()?.textContent).toContain('原 Token'));
    expect(postPaths(fetchMock)).toEqual([]);

    const confirm = [...topModal().querySelectorAll<HTMLButtonElement>('button')]
      .find((b) => b.classList.contains('btn-primary') || b.classList.contains('btn-danger'))!;
    confirm.click();
    await vi.waitFor(() => expect(postPaths(fetchMock)).toContain('/api/settings/mcp/tokens/2/reissue'));
    expect(postPaths(fetchMock).some((p) => p.endsWith('/revoke'))).toBe(false);
  });
});

describe('OAuth consent page', () => {
  const QUERY = 'client_id=mcc_test&redirect_uri=https%3A%2F%2Fchatgpt.com%2Fcb&response_type=code&state=s1';
  const PREVIEW = {
    client: {
      client_id: 'mcc_test',
      client_name: 'ChatGPT',
      client_uri: '',
      redirect_uri: 'https://chatgpt.com/cb',
      redirect_host: 'chatgpt.com',
    },
    requested_scopes: ['mail:read'],
    scopes_requested: true,
    existing_grants: 0,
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
    expect(modal.textContent).not.toContain('会被这次授权替换');
    expect(modal.textContent).not.toContain('没有请求具体的 MailCast 权限');
    expect(document.activeElement?.id).toBe('mcp-token-name');
    const send = modal.querySelector<HTMLInputElement>('#mcp-scope-send');
    expect(send?.disabled).toBe(true);
    expect(modal.querySelector<HTMLInputElement>('#mcp-scope-read')?.disabled).toBe(false);
  });

  it('warns about an unscoped request and a grant it would replace', async () => {
    await bootConsent((path) => (path.endsWith('/preview')
      ? json({ ...PREVIEW, requested_scopes: ['mail:read', 'mail:send'], scopes_requested: false, existing_grants: 1 })
      : json({}, 500)));
    const modal = topModal();
    expect(modal.textContent).toContain('已有 1 个授权');
    expect(modal.textContent).toContain('没有请求具体的 MailCast 权限');
    expect(modal.textContent).toContain('未指定');
  });

  it('cannot be dismissed by Escape or a backdrop click, only by a decision', async () => {
    await bootConsent((path) => (path.endsWith('/preview') ? json(PREVIEW) : json({}, 500)));
    const overlay = topModal();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    overlay.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(overlay.isConnected).toBe(true);
    expect(document.querySelector('#mcp-oauth-consent-form')).not.toBeNull();
    expect(overlay.querySelector('[data-act="dismiss"]')).toBeNull();
    expect(window.location.pathname).toBe('/oauth/consent');
  });

  it('approves with the original query and the chosen policy, then hands control back to the client', async () => {
    const bodies: Record<string, unknown>[] = [];
    const { assign } = await bootConsent((path, body) => {
      if (path.endsWith('/preview')) return json(PREVIEW);
      bodies.push(body);
      return json({ redirect_to: 'https://chatgpt.com/cb?code=mco_x&state=s1&iss=https%3A%2F%2Fmail.example.com' });
    });
    topModal().querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(assign).toHaveBeenCalled());
    expect(bodies[0].query).toBe(QUERY);
    expect((bodies[0].policy as { scopes: string[]; name: string }).scopes).toEqual(['mail:read']);
    expect((bodies[0].policy as { name: string }).name).toBe('ChatGPT');
    expect(String(assign.mock.calls[0][0])).toContain('code=mco_x');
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
