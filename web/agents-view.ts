import { bindPolicyFields, policyFieldsHtml } from './agent-policy-form.js';
import type { AgentTokenSummary, CreatedAgentTokenResponse, McpAdminResponse } from './api-types.js';
import { $, ICONS, api, closeModal, confirmDialog, copyText, errorMessage, escapeHtml } from './app.js';
import { fullTime, isUnauthorized, openModal, relTime, toast } from './app.js';

// ── Agent 接入 (MCP) view ──

type ClientKey = 'json' | 'claude' | 'codex';

interface Snippet {
  label: string;
  code: string;
}

// The placeholder matches the ${NAME} env-var syntax that Claude Code and most
// MCP managers expand inside .mcp.json, so the template works unedited once
// the variable is set.
const TOKEN_PLACEHOLDER = '${MAILCAST_MCP_TOKEN}';

// Copying needs the plaintext, so it is fetched per click from an audited
// endpoint and kept only in the open modal; nothing is cached or stored.
function maskToken(token: string): string {
  return `${token.slice(0, 3)}${'•'.repeat(16)}${token.slice(-4)}`;
}

// Safari only lets a page write the clipboard inside the click handler.
// ClipboardItem accepts a promise, so the reveal request can resolve after
// the handler returns; other browsers fall back to writeText once it does.
// Resolves to whether the clipboard actually took the text, so the caller
// never reports a copy that did not happen (copyText toasts the failure).
async function copyLater(getText: () => Promise<string>, label: string): Promise<boolean> {
  const textPromise = getText();
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    try {
      await navigator.clipboard.write([
        new ClipboardItem({ 'text/plain': textPromise.then((text) => new Blob([text], { type: 'text/plain' })) }),
      ]);
      toast(`${label}已复制`, 'success');
      return true;
    } catch {
      // Rethrows here if the reveal itself failed; otherwise retry below.
      await textPromise;
    }
  }
  return copyText(await textPromise, label);
}

const agentsView = (() => {
  let mcpData: McpAdminResponse | null = null;

  function endpointUrl(): string {
    return `${window.location.origin}${mcpData?.endpoint_path || '/mcp'}`;
  }

  function buildSnippets(token: string): Record<ClientKey, Snippet> {
    const endpoint = endpointUrl();
    return {
      json: {
        label: 'JSON',
        code: JSON.stringify({
          mcpServers: {
            mailcast: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${token}` } },
          },
        }, null, 2),
      },
      claude: {
        label: 'Claude Code',
        code: `claude mcp add --transport http mailcast ${endpoint} \\\n  --header "Authorization: Bearer ${token}"`,
      },
      codex: {
        label: 'Codex',
        code: [
          '[mcp_servers.mailcast]',
          `url = "${endpoint}"`,
          `http_headers = { Authorization = "Bearer ${token}" }`,
        ].join('\n'),
      },
    };
  }

  // One code block with client tabs and a copy button in its header bar,
  // shared by the page (placeholder token) and the created-token modal (real
  // token) so both show the same thing in the same place.
  // `display` is what the block shows; the copy button always copies the
  // real value, so a masked token never ends up in a client config.
  function mountSnippet(host: HTMLElement, token: string, display = token) {
    const snippets = buildSnippets(token);
    let shown = buildSnippets(display);
    let current: ClientKey = 'json';
    host.innerHTML = `
      <div class="mcp-snippet">
        <div class="mcp-snippet-bar">
          <div class="mcp-snippet-tabs" role="tablist" aria-label="客户端">
            ${(Object.keys(snippets) as ClientKey[]).map((key) => `
              <button type="button" role="tab" data-client="${key}" aria-selected="${key === current}">${snippets[key].label}</button>`).join('')}
          </div>
          <button type="button" class="mcp-snippet-copy" data-snippet-copy>${ICONS.copy}<span>复制</span></button>
        </div>
        <pre class="mcp-snippet-code"><code>${escapeHtml(shown[current].code)}</code></pre>
      </div>`;

    const code = $('.mcp-snippet-code code', host);
    host.querySelectorAll<HTMLButtonElement>('[data-client]').forEach((tab) => {
      tab.addEventListener('click', () => {
        current = tab.dataset.client as ClientKey;
        host.querySelectorAll<HTMLButtonElement>('[data-client]').forEach((other) => {
          other.setAttribute('aria-selected', String(other === tab));
        });
        code.textContent = shown[current].code;
      });
    });
    $('[data-snippet-copy]', host).addEventListener('click', () => {
      void copyText(snippets[current].code, `${snippets[current].label} 配置`);
    });
    return {
      setRevealed(revealed: boolean) {
        shown = buildSnippets(revealed ? token : display);
        code.textContent = shown[current].code;
      },
    };
  }

  // A masked secret with show/hide and copy. Revealing it also unmasks the
  // snippet below so the two never disagree.
  function secretFieldHtml(token: string): string {
    return `
      <div class="mcp-copy-field mcp-secret-field">
        <code data-secret-value>${escapeHtml(maskToken(token))}</code>
        <button type="button" class="icon-btn" data-secret-toggle aria-pressed="false" title="显示 Token" aria-label="显示 Token">${ICONS.eye}</button>
        <button type="button" class="icon-btn" data-secret-copy title="复制 Token" aria-label="复制 Token">${ICONS.copy}</button>
      </div>`;
  }

  function bindSecretField(overlay: HTMLElement, token: string, onReveal: (revealed: boolean) => void) {
    const value = $('[data-secret-value]', overlay);
    const toggle = $<HTMLButtonElement>('[data-secret-toggle]', overlay);
    toggle.addEventListener('click', () => {
      const revealed = toggle.getAttribute('aria-pressed') !== 'true';
      toggle.setAttribute('aria-pressed', String(revealed));
      const label = revealed ? '隐藏 Token' : '显示 Token';
      toggle.title = label;
      toggle.setAttribute('aria-label', label);
      toggle.innerHTML = revealed ? ICONS.eyeOff : ICONS.eye;
      value.textContent = revealed ? token : maskToken(token);
      onReveal(revealed);
    });
    $('[data-secret-copy]', overlay).addEventListener('click', () => void copyText(token, 'Token'));
  }

  async function revealToken(id: number): Promise<CreatedAgentTokenResponse> {
    return api<CreatedAgentTokenResponse>(`/settings/mcp/tokens/${id}/reveal`, { method: 'POST' });
  }

  function tokenRow(token: AgentTokenSummary): string {
    const statusLabel = { active: '有效', revoked: '已吊销', expired: '已过期' }[token.status];
    const allPrefixes = token.prefixes.includes('*');
    const prefixTags = allPrefixes
      ? '<span class="mcp-tag is-warn">全部前缀</span>'
      : token.prefixes.map((p) => `<span class="mcp-tag mono">${escapeHtml(p)}@</span>`).join('');
    const canSend = token.scopes.includes('mail:send');
    const scopeTags = [
      token.scopes.includes('mail:read') ? '<span class="mcp-tag">读取</span>' : '',
      canSend
        ? `<span class="mcp-tag${token.recipient_policy === 'any' ? ' is-warn' : ''}">发信 · ${token.recipient_policy === 'any'
          ? '不限收件人'
          : `白名单 ${token.recipient_allowlist.length}`}</span>`
        : '',
    ].join('');
    const isOAuth = token.kind === 'oauth';
    const meta = [
      isOAuth
        ? `回调 ${escapeHtml(token.oauth_redirect_host || '未知')}`
        : `<code>${escapeHtml(token.token_hint)}</code>`,
      token.last_used_at
        ? `${escapeHtml(relTime(token.last_used_at))}使用${token.last_used_ip ? ` · ${escapeHtml(token.last_used_ip)}` : ''}`
        : '尚未使用',
      token.expires_at ? `${escapeHtml(fullTime(token.expires_at).slice(0, 10))} 到期` : '永不过期',
      canSend ? `${token.send_limit_hour}/时 · ${token.send_limit_day}/天` : '',
    ].filter(Boolean).join('<span class="mcp-sep">·</span>');

    return `
      <article class="mcp-token-row is-${escapeHtml(token.status)}">
        <div class="mcp-token-main">
          <div class="mcp-token-title">
            <strong>${escapeHtml(token.name)}</strong>
            ${isOAuth ? '<span class="mcp-tag is-oauth">OAuth</span>' : ''}
            ${isOAuth && token.status === 'active' && !token.oauth_connected ? '<span class="mcp-tag is-warn">需重新连接</span>' : ''}
            <span class="mcp-state is-${escapeHtml(token.status)}">${statusLabel}</span>
          </div>
          <div class="mcp-token-tags">${prefixTags}${token.allow_plus_tags && !allPrefixes ? '<span class="mcp-tag mono">+tag</span>' : ''}${scopeTags}</div>
          <div class="mcp-token-meta">${meta}</div>
          ${token.status === 'active' ? copyNote(token) : ''}
        </div>
        ${token.status === 'active' ? tokenActions(token) : ''}
      </article>`;
  }

  function copyNote(token: AgentTokenSummary): string {
    if (token.copy_state === 'legacy') {
      return '<p class="mcp-token-note">只保存了哈希（创建于旧版本，或创建时未配置 TOKEN_VAULT_KEY），无法再次复制。可以按相同权限生成一个可复制的新 Token，原 Token 继续有效。</p>';
    }
    if (token.copy_state === 'key_changed') {
      return '<p class="mcp-token-note">TOKEN_VAULT_KEY 更换后无法解密，Token 本身仍然有效。可以按相同权限生成一个可复制的新 Token。</p>';
    }
    if (token.copy_state === 'vault_disabled') {
      return '<p class="mcp-token-note">未配置有效的 TOKEN_VAULT_KEY，复制功能已停用，Token 本身仍然有效。</p>';
    }
    if (token.kind === 'oauth' && !token.oauth_connected) {
      return '<p class="mcp-token-note">刷新凭据已失效或过期，需要在客户端里重新连接。</p>';
    }
    return '';
  }

  function tokenActions(token: AgentTokenSummary): string {
    const revoke = `<button type="button" class="btn btn-sm btn-ghost mcp-danger-link" data-revoke-token="${token.id}">${token.kind === 'oauth' ? '断开' : '吊销'}</button>`;
    if (token.copy_state === 'available') {
      return `
        <div class="mcp-token-actions">
          <button type="button" class="btn btn-sm" data-copy-token="${token.id}">${ICONS.copy}<span>复制</span></button>
          <button type="button" class="btn btn-sm btn-ghost" data-config-token="${token.id}">配置</button>
          ${revoke}
        </div>`;
    }
    if (token.copy_state === 'legacy' || token.copy_state === 'key_changed') {
      return `
        <div class="mcp-token-actions">
          <button type="button" class="btn btn-sm btn-ghost" data-reissue-token="${token.id}">生成可复制的新 Token</button>
          ${revoke}
        </div>`;
    }
    return `<div class="mcp-token-actions">${revoke}</div>`;
  }

  function render() {
    if (!mcpData) return;
    const { settings, tokens, usage } = mcpData;
    const activeCount = tokens.filter((t) => t.status === 'active').length;

    $<HTMLInputElement>('#mcp-enabled').checked = settings.enabled;
    $('#mcp-status-desc').textContent = settings.enabled
      ? '已启用，有效 Token 可以连接。'
      : '已停用，所有 Token 暂时无法连接；重新启用后恢复。';
    $('#mcp-endpoint-url').textContent = endpointUrl();

    $<HTMLInputElement>('#mcp-daily-limit').value = String(settings.daily_send_limit);
    const limit = settings.daily_send_limit;
    const used = usage.instance_day_used;
    $('#mcp-usage-count').textContent = `${used} / ${limit}`;
    const bar = $('#mcp-usage-bar');
    bar.style.width = `${limit > 0 ? Math.min(100, (used / limit) * 100) : 0}%`;
    bar.classList.toggle('is-full', limit > 0 && used >= limit);

    const vaultBanner = $('#mcp-vault-banner');
    vaultBanner.hidden = mcpData.token_vault === 'ready';
    $('[data-vault-message]', vaultBanner).textContent = mcpData.token_vault === 'invalid'
      ? 'TOKEN_VAULT_KEY 格式无效（需要 32 字节以上的随机值，base64 或 hex 编码，且不能与管理密码相同），复制功能已停用。'
      : '未配置 TOKEN_VAULT_KEY：新建的 Token 只显示一次，复制功能已停用。现有 Token 不受影响。';

    $('#mcp-token-count').textContent = tokens.length ? `${activeCount} 个有效` : '';
    $('#mcp-tokens-footer').hidden = activeCount < 2;
    $('#mcp-tokens-list').innerHTML = tokens.length
      ? tokens.map(tokenRow).join('')
      : `
        <div class="mcp-empty">
          <span class="mcp-empty-icon">${ICONS.key}</span>
          <strong>还没有 Token</strong>
          <small>新建一个 Token，再把配置粘贴进 Claude Code 或 Codex；ChatGPT 通过 OAuth 连接，不需要 Token。</small>
        </div>`;
  }

  async function refresh() {
    mcpData = await api<McpAdminResponse>('/settings/mcp');
    render();
  }

  async function load() {
    try {
      await refresh();
    } catch (error) {
      if (!isUnauthorized(error)) toast(`加载 Agent 接入设置失败：${errorMessage(error)}`, 'error');
    }
  }

  async function saveSettings(enabled: boolean, dailySendLimit: number) {
    await api('/settings/mcp', {
      method: 'PUT',
      body: JSON.stringify({ enabled, daily_send_limit: dailySendLimit }),
    });
    await refresh();
  }

  // Shows a token with its client configs. Used right after creating one and
  // from the list's 配置 button; the token stays masked until asked for.
  function openTokenModal(created: CreatedAgentTokenResponse, { justCreated = false } = {}) {
    const copyable = created.item.copy_state === 'available';
    const notice = !justCreated
      ? '已从加密存储取出。默认隐藏显示，复制按钮始终复制完整值。'
      : copyable
        ? 'Token 默认隐藏显示。以后也可以在列表里点「复制」或「配置」再次取用。'
        : '完整 Token 只显示这一次。关闭前请复制，或直接把下方配置粘贴进客户端。';
    const overlay = openModal(`
      <div class="modal-header">
        <div class="modal-heading">
          <h3 class="modal-title">${justCreated ? 'Token 已创建' : '客户端配置'}</h3>
          <p class="modal-subtitle">${escapeHtml(created.item.name)}</p>
        </div>
        <button type="button" class="icon-btn" data-act="close" title="关闭" aria-label="关闭">${ICONS.close}</button>
      </div>
      <div class="modal-body mcp-modal-body">
        <p class="mcp-notice">${ICONS.alert}<span>${notice}</span></p>
        <div class="field">
          <span class="field-label">Token</span>
          ${secretFieldHtml(created.token)}
        </div>
        <div class="field">
          <span class="field-label">客户端配置</span>
          <div data-snippet-host></div>
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn btn-primary" data-act="close">完成</button>
      </div>
    `);
    overlay.querySelectorAll('[data-act="close"]').forEach((btn) => btn.addEventListener('click', closeModal));
    const snippet = mountSnippet($('[data-snippet-host]', overlay), created.token, maskToken(created.token));
    bindSecretField(overlay, created.token, (revealed) => snippet.setRevealed(revealed));
  }

  function openCreateModal() {
    const overlay = openModal(`
      <form id="mcp-create-token-form" novalidate>
        <div class="modal-header">
          <div class="modal-heading">
            <h3 class="modal-title">新建 Token</h3>
            <p class="modal-subtitle">只授予 Agent 完成任务所需的前缀和权限。</p>
          </div>
          <button type="button" class="icon-btn" data-act="close" title="关闭" aria-label="关闭">${ICONS.close}</button>
        </div>
        <div class="modal-body mcp-modal-body">
          ${policyFieldsHtml({ knownPrefixes: mcpData?.known_prefixes ?? [] })}
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-act="close">取消</button>
          <button type="submit" class="btn btn-primary">创建</button>
        </div>
      </form>
    `);
    overlay.querySelectorAll('[data-act="close"]').forEach((btn) => btn.addEventListener('click', closeModal));
    const policy = bindPolicyFields(overlay);

    const form = $<HTMLFormElement>('#mcp-create-token-form', overlay);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = $<HTMLButtonElement>('button[type="submit"]', form);
      button.disabled = true;
      try {
        const created = await api<CreatedAgentTokenResponse>('/settings/mcp/tokens', {
          method: 'POST',
          body: JSON.stringify(policy.collect()),
        });
        closeModal();
        await refresh();
        openTokenModal(created, { justCreated: true });
      } catch (error) {
        if (!isUnauthorized(error)) toast(`创建失败：${errorMessage(error)}`, 'error');
      } finally {
        button.disabled = false;
      }
    });

    $('#mcp-token-name', overlay).focus();
  }

  async function reissue(token: AgentTokenSummary, button: HTMLButtonElement) {
    const confirmed = await confirmDialog({
      title: '生成可复制的新 Token',
      message: `会按「${token.name}」的前缀、权限和到期时间生成一个新 Token，以后可以随时复制。原 Token（${token.token_hint}）不会被吊销，换好客户端配置后可以再手动吊销它。`,
      confirmText: '生成',
    });
    if (!confirmed) return;
    button.disabled = true;
    try {
      const created = await api<CreatedAgentTokenResponse>(`/settings/mcp/tokens/${token.id}/reissue`, { method: 'POST' });
      await refresh();
      openTokenModal(created, { justCreated: true });
    } catch (error) {
      if (!isUnauthorized(error)) toast(`生成失败：${errorMessage(error)}`, 'error');
      button.disabled = false;
    }
  }

  async function revoke(token: AgentTokenSummary, button: HTMLButtonElement) {
    const isOAuth = token.kind === 'oauth';
    const confirmed = await confirmDialog({
      title: isOAuth ? '断开 OAuth 连接' : '吊销 Token',
      message: isOAuth
        ? `确定断开「${token.name}」吗？该客户端的访问凭据会立即失效，需要重新授权才能再连接。`
        : `确定吊销「${token.name}」（${token.token_hint}）吗？吊销后无法恢复，审计记录会保留。`,
      confirmText: isOAuth ? '断开' : '吊销',
    });
    if (!confirmed) return;
    button.disabled = true;
    try {
      await api(`/settings/mcp/tokens/${token.id}/revoke`, { method: 'POST' });
      await refresh();
      toast(isOAuth ? '已断开连接' : 'Token 已吊销', 'success');
    } catch (error) {
      if (!isUnauthorized(error)) toast(`吊销失败：${errorMessage(error)}`, 'error');
      button.disabled = false;
    }
  }

  function init() {
    // The page snippet uses the placeholder; window.location.origin is all it
    // needs, so it can render before the settings request returns.
    mountSnippet($('#mcp-config-snippet'), TOKEN_PLACEHOLDER);
    $('#mcp-endpoint-url').textContent = endpointUrl();
    $('#mcp-copy-endpoint').innerHTML = ICONS.copy;
    $('#mcp-vault-banner').insertAdjacentHTML('afterbegin', ICONS.alert);
    $('#mcp-copy-endpoint').addEventListener('click', () => void copyText(endpointUrl(), '端点地址'));
    $('#mcp-create-token').addEventListener('click', openCreateModal);

    // The switch saves on change: it is the kill switch for every token, so
    // making it wait for a separate save button would hide that it took effect.
    const enabledSwitch = $<HTMLInputElement>('#mcp-enabled');
    enabledSwitch.addEventListener('change', async () => {
      if (!mcpData) return;
      const enabled = enabledSwitch.checked;
      if (!enabled) {
        const confirmed = await confirmDialog({
          title: '停用 MCP 服务',
          message: '停用后所有 Token 立即无法连接，正在运行的 Agent 会失去访问权限。Token 本身会保留，重新启用即可恢复。',
          confirmText: '停用',
        });
        if (!confirmed) {
          enabledSwitch.checked = true;
          return;
        }
      }
      enabledSwitch.disabled = true;
      try {
        await saveSettings(enabled, mcpData.settings.daily_send_limit);
        toast(enabled ? 'MCP 服务已启用' : 'MCP 服务已停用', 'success');
      } catch (error) {
        enabledSwitch.checked = !enabled;
        if (!isUnauthorized(error)) toast(`保存失败：${errorMessage(error)}`, 'error');
      } finally {
        enabledSwitch.disabled = false;
      }
    });

    $('#mcp-settings-form').addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!mcpData) return;
      const form = event.target as HTMLFormElement;
      const button = $<HTMLButtonElement>('button[type="submit"]', form);
      button.disabled = true;
      try {
        await saveSettings(mcpData.settings.enabled, Number($<HTMLInputElement>('#mcp-daily-limit', form).value));
        toast('发信额度已保存', 'success');
      } catch (error) {
        if (!isUnauthorized(error)) toast(`保存失败：${errorMessage(error)}`, 'error');
      } finally {
        button.disabled = false;
      }
    });

    $('#mcp-revoke-all').addEventListener('click', async () => {
      const confirmed = await confirmDialog({
        title: '吊销全部 Token',
        message: '所有有效 Token 会立即失效，正在运行的 Agent 将失去访问权限。此操作无法撤销。',
        confirmText: '全部吊销',
      });
      if (!confirmed) return;
      try {
        await api('/settings/mcp/tokens/revoke-all', { method: 'POST' });
        await refresh();
        toast('已吊销全部 Token', 'success');
      } catch (error) {
        if (!isUnauthorized(error)) toast(`吊销失败：${errorMessage(error)}`, 'error');
      }
    });

    $('#mcp-tokens-list').addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>(
        '[data-copy-token], [data-config-token], [data-reissue-token], [data-revoke-token]',
      );
      if (!button || button.disabled) return;
      const id = button.dataset.copyToken ?? button.dataset.configToken ?? button.dataset.reissueToken ?? button.dataset.revokeToken;
      const token = mcpData?.tokens.find((item) => String(item.id) === id);
      if (!token) return;

      if (button.dataset.copyToken) {
        // Called synchronously inside the click so Safari keeps the gesture.
        void copyLater(async () => (await revealToken(token.id)).token, 'Token').catch((error) => {
          if (!isUnauthorized(error)) toast(`复制失败：${errorMessage(error)}`, 'error');
        });
      } else if (button.dataset.configToken) {
        button.disabled = true;
        revealToken(token.id)
          .then((revealed) => openTokenModal(revealed))
          .catch((error) => {
            if (!isUnauthorized(error)) toast(`读取失败：${errorMessage(error)}`, 'error');
          })
          .finally(() => { button.disabled = false; });
      } else if (button.dataset.reissueToken) {
        void reissue(token, button);
      } else {
        void revoke(token, button);
      }
    });
  }

  return { load, init };
})();

export { agentsView };
