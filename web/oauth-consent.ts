import { bindPolicyFields, policyFieldsHtml } from './agent-policy-form.js';
import type { McpAdminResponse, OAuthConsentPreview, OAuthDecisionResponse } from './api-types.js';
import { $, ICONS, api, closeModal, errorMessage, escapeHtml, isUnauthorized, openModal, toast } from './app.js';

// OAuth consent screen. The Worker's /api/oauth/authorize validates the
// request and redirects here (/oauth/consent?<original query>), where the
// signed-in administrator decides what the client may access. The query is
// sent back verbatim and re-validated by the server on every call.

export const CONSENT_PATH = '/oauth/consent';

const SCOPE_LABELS: Record<string, string> = {
  'mail:read': '读取邮件',
  'mail:send': '发送与回复',
};

function leaveConsentPage() {
  // Drop the authorization query from the address bar and history, so a
  // reload does not reopen a request that was already handled.
  history.replaceState(null, '', '/');
}

function clientSummary(preview: OAuthConsentPreview): string {
  const { client } = preview;
  const name = client.client_name || client.client_host || '未命名客户端';
  // A metadata-document client is identified by the domain hosting its
  // client_id URL; a registered client chose its own name, so say so.
  const identity = client.source === 'metadata'
    ? `<span class="mcp-tag">已验证域名 ${escapeHtml(client.client_host)}</span>`
    : '<span class="mcp-tag is-warn">自行注册，名称未经验证</span>';
  return `
    <div class="mcp-consent-client">
      <span class="mcp-consent-icon">${ICONS.shield}</span>
      <div>
        <strong>${escapeHtml(name)}</strong>
        <div class="mcp-token-tags">${identity}</div>
      </div>
    </div>
    <dl class="mcp-consent-facts">
      <dt>授权后跳转到</dt>
      <dd><code>${escapeHtml(client.redirect_host)}</code></dd>
      <dt>请求的权限</dt>
      <dd>${preview.requested_scopes.map((s) => escapeHtml(SCOPE_LABELS[s] ?? s)).join('、')}</dd>
      <dt>访问的资源</dt>
      <dd><code>${escapeHtml(preview.resource)}</code></dd>
    </dl>`;
}

async function decide(path: 'approve' | 'deny', query: string, policy?: Record<string, unknown>) {
  const result = await api<OAuthDecisionResponse>(`/settings/mcp/oauth/${path}`, {
    method: 'POST',
    body: JSON.stringify(policy ? { query, policy } : { query }),
  });
  leaveConsentPage();
  window.location.assign(result.redirect_to);
}

function openErrorModal(message: string) {
  const overlay = openModal(`
    <div class="modal-header">
      <div class="modal-heading">
        <h3 class="modal-title">授权请求无效</h3>
      </div>
      <button type="button" class="icon-btn" data-act="close" title="关闭" aria-label="关闭">${ICONS.close}</button>
    </div>
    <div class="modal-body">
      <p class="mcp-notice is-risk">${ICONS.alert}<span>${escapeHtml(message)}</span></p>
      <p class="field-help">请回到发起连接的应用重新尝试。</p>
    </div>
    <div class="modal-footer">
      <button type="button" class="btn btn-primary" data-act="close">知道了</button>
    </div>
  `, { small: true });
  overlay.querySelectorAll('[data-act="close"]').forEach((btn) => btn.addEventListener('click', closeModal));
  overlay.addEventListener('modal-closed', leaveConsentPage);
}

export async function openOAuthConsentIfRequested(): Promise<void> {
  if (window.location.pathname !== CONSENT_PATH) return;
  const query = window.location.search.replace(/^\?/, '');

  let preview: OAuthConsentPreview;
  let knownPrefixes: string[] = [];
  try {
    const [previewResult, mcp] = await Promise.all([
      api<OAuthConsentPreview>('/settings/mcp/oauth/preview', {
        method: 'POST',
        body: JSON.stringify({ query }),
      }),
      api<McpAdminResponse>('/settings/mcp').catch(() => null),
    ]);
    preview = previewResult;
    knownPrefixes = mcp?.known_prefixes ?? [];
  } catch (error) {
    if (!isUnauthorized(error)) openErrorModal(errorMessage(error));
    return;
  }

  const clientName = preview.client.client_name || preview.client.client_host || 'OAuth 客户端';
  const overlay = openModal(`
    <form id="mcp-oauth-consent-form" novalidate>
      <div class="modal-header">
        <div class="modal-heading">
          <h3 class="modal-title">授权访问 MailCast</h3>
          <p class="modal-subtitle">确认后，该应用可以在下面的范围内通过 MCP 访问邮件。</p>
        </div>
        <button type="button" class="icon-btn" data-act="dismiss" title="关闭" aria-label="关闭">${ICONS.close}</button>
      </div>
      <div class="modal-body mcp-modal-body">
        ${clientSummary(preview)}
        ${preview.mcp_enabled ? '' : `<p class="mcp-notice is-risk">${ICONS.alert}<span>MCP 服务当前已停用。授权会保存，但在「Agent 接入」里重新启用前无法连接。</span></p>`}
        <p class="mcp-notice">${ICONS.alert}<span>只授权你主动发起的连接。如果你没有在这个应用里点过「连接」，请拒绝。</span></p>
        ${policyFieldsHtml({
          knownPrefixes,
          name: clientName.slice(0, 60),
          allowedScopes: preview.requested_scopes,
        })}
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" data-act="deny">拒绝</button>
        <button type="submit" class="btn btn-primary">授权</button>
      </div>
    </form>
  `, { wide: true });

  const policy = bindPolicyFields(overlay);
  const form = $<HTMLFormElement>('#mcp-oauth-consent-form', overlay);
  const buttons = () => overlay.querySelectorAll<HTMLButtonElement>('.modal-footer button');
  let decided = false;

  const run = async (action: () => Promise<void>, failure: string) => {
    buttons().forEach((b) => { b.disabled = true; });
    try {
      decided = true;
      await action();
    } catch (error) {
      decided = false;
      if (!isUnauthorized(error)) toast(`${failure}：${errorMessage(error)}`, 'error');
      buttons().forEach((b) => { b.disabled = false; });
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(() => decide('approve', query, policy.collect()), '授权失败');
  });
  $('[data-act="deny"]', overlay).addEventListener('click', () => {
    void run(() => decide('deny', query), '操作失败');
  });
  $('[data-act="dismiss"]', overlay).addEventListener('click', closeModal);
  // Closing without a decision just leaves the page; the client gets no
  // callback and its pending request expires on its side.
  overlay.addEventListener('modal-closed', () => {
    if (!decided) leaveConsentPage();
  });
}
