import type { AgentScope } from './api-types.js';
import { $, ICONS, escapeHtml } from './app.js';

// The access policy fields shared by "新建 Token" and the OAuth consent
// screen: both end in the same agent_tokens policy, so they ask the same
// questions with the same defaults and warnings.

export interface PolicyFormOptions {
  knownPrefixes: string[];
  name?: string;
  namePlaceholder?: string;
  // Scopes the administrator may grant. The OAuth consent screen passes the
  // client's requested scopes so it can grant less but never more.
  allowedScopes?: AgentScope[];
}

export interface PolicyForm {
  collect(): Record<string, unknown>;
}

const EXPIRY_OPTIONS = [
  { value: '30', label: '30 天' },
  { value: '90', label: '90 天' },
  { value: '365', label: '1 年' },
  { value: '', label: '永不过期' },
];

export function policyFieldsHtml(options: PolicyFormOptions): string {
  const defaultPrefix = options.knownPrefixes[0] || 'agent';
  const allowed = options.allowedScopes ?? ['mail:read', 'mail:send'];
  const canRead = allowed.includes('mail:read');
  const canSend = allowed.includes('mail:send');
  const notRequested = '<em class="mcp-scope-off">客户端未请求</em>';
  return `
    <div class="field">
      <label class="field-label" for="mcp-token-name">名称</label>
      <input id="mcp-token-name" type="text" maxlength="60" value="${escapeHtml(options.name ?? '')}" placeholder="${escapeHtml(options.namePlaceholder ?? '例如：Codex 本机 / 注册验证码')}" autocomplete="off" required>
    </div>

    <div class="field">
      <label class="field-label" for="mcp-token-prefixes">可访问的前缀</label>
      <input id="mcp-token-prefixes" type="text" value="${escapeHtml(defaultPrefix)}" placeholder="agent, ci" autocomplete="off" spellcheck="false" required>
      <div class="mcp-chips" role="group" aria-label="常用前缀">
        ${options.knownPrefixes.slice(0, 12).map((p) => `<button type="button" class="mcp-chip" data-prefix="${escapeHtml(p)}" aria-pressed="false">${escapeHtml(p)}</button>`).join('')}
        <button type="button" class="mcp-chip is-wildcard" data-prefix="*" aria-pressed="false">全部 *</button>
      </div>
      <label class="checkbox-row mcp-subtle-check">
        <input id="mcp-token-plus-tags" type="checkbox" checked>
        <span>读取时包含 +tag 子地址，例如 ci 也能读 ci+github@</span>
      </label>
    </div>

    <div class="field">
      <span class="field-label">权限</span>
      <div class="mcp-scope-grid">
        <label class="mcp-scope${canRead ? '' : ' is-disabled'}">
          <input id="mcp-scope-read" type="checkbox"${canRead ? ' checked' : ' disabled'}>
          <span class="mcp-scope-text"><strong>读取邮件</strong><small>查信、读信、等待验证码${canRead ? '' : ` · ${notRequested}`}</small></span>
        </label>
        <label class="mcp-scope${canSend ? '' : ' is-disabled'}">
          <input id="mcp-scope-send" type="checkbox"${canSend ? '' : ' disabled'}>
          <span class="mcp-scope-text"><strong>发送与回复</strong><small>发新信、回复、查看发件记录${canSend ? '' : ` · ${notRequested}`}</small></span>
        </label>
      </div>
    </div>

    <div id="mcp-send-guardrails" class="mcp-guardrails" hidden>
      <div class="field">
        <label class="field-label" for="mcp-recipient-policy">收件人</label>
        <select id="mcp-recipient-policy">
          <option value="allowlist">只能发给白名单（推荐）</option>
          <option value="any">可以发给任意地址</option>
        </select>
      </div>
      <div class="field" id="mcp-allowlist-field">
        <label class="field-label" for="mcp-recipient-allowlist">白名单</label>
        <textarea id="mcp-recipient-allowlist" rows="3" placeholder="alice@example.com&#10;@company.com" spellcheck="false"></textarea>
        <small class="field-help">每行一个完整地址，或用 @company.com 放行整个域名。</small>
      </div>
      <div class="mcp-limit-grid">
        <div class="field">
          <label class="field-label" for="mcp-limit-hour">每小时上限</label>
          <input id="mcp-limit-hour" type="number" min="1" max="1000" value="10">
        </div>
        <div class="field">
          <label class="field-label" for="mcp-limit-day">每日上限</label>
          <input id="mcp-limit-day" type="number" min="1" max="10000" value="30">
        </div>
      </div>
    </div>

    <div class="field">
      <span class="field-label">有效期</span>
      <div class="segmented mcp-expiry" role="group" aria-label="有效期">
        ${EXPIRY_OPTIONS.map((o) => `<button type="button" data-expiry="${o.value}" aria-pressed="${o.value === '90'}">${o.label}</button>`).join('')}
      </div>
    </div>

    <div id="mcp-risk-warning" class="mcp-notice is-risk" role="alert" hidden></div>`;
}

export function bindPolicyFields(root: HTMLElement): PolicyForm {
  const prefixesInput = $<HTMLInputElement>('#mcp-token-prefixes', root);
  const readCheck = $<HTMLInputElement>('#mcp-scope-read', root);
  const sendCheck = $<HTMLInputElement>('#mcp-scope-send', root);
  const policySelect = $<HTMLSelectElement>('#mcp-recipient-policy', root);
  const riskWarning = $('#mcp-risk-warning', root);
  let expiry = '90';

  const parsePrefixes = () => prefixesInput.value
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  // The text input is the single source of truth; chips only mirror it, so
  // typing a known prefix by hand lights its chip too.
  const sync = () => {
    const prefixes = parsePrefixes();
    root.querySelectorAll<HTMLButtonElement>('[data-prefix]').forEach((chip) => {
      chip.setAttribute('aria-pressed', String(prefixes.includes(chip.dataset.prefix ?? '')));
    });
    const canSend = sendCheck.checked;
    $('#mcp-send-guardrails', root).hidden = !canSend;
    $('#mcp-allowlist-field', root).hidden = policySelect.value !== 'allowlist';

    const warnings: string[] = [];
    if (prefixes.includes('*')) warnings.push('「全部 *」可以访问实例里所有收件地址。');
    if (readCheck.checked && canSend && policySelect.value === 'any') {
      warnings.push('同时能读信、又能发往任意地址：如果邮件里藏有 Prompt Injection，Agent 可能把内容转发出去。建议改用白名单。');
    }
    riskWarning.innerHTML = warnings.length ? `${ICONS.alert}<span>${warnings.map(escapeHtml).join(' ')}</span>` : '';
    riskWarning.hidden = warnings.length === 0;
  };

  root.querySelectorAll<HTMLButtonElement>('[data-prefix]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const value = chip.dataset.prefix ?? '';
      const current = parsePrefixes();
      let next: string[];
      if (current.includes(value)) next = current.filter((p) => p !== value);
      else if (value === '*') next = ['*'];
      else next = [...current.filter((p) => p !== '*'), value];
      prefixesInput.value = next.join(', ');
      sync();
    });
  });
  root.querySelectorAll<HTMLButtonElement>('[data-expiry]').forEach((btn) => {
    btn.addEventListener('click', () => {
      expiry = btn.dataset.expiry ?? '';
      root.querySelectorAll<HTMLButtonElement>('[data-expiry]').forEach((other) => {
        other.setAttribute('aria-pressed', String(other === btn));
      });
    });
  });
  [prefixesInput, readCheck, sendCheck, policySelect].forEach((el) => {
    el.addEventListener(el === prefixesInput ? 'input' : 'change', sync);
  });
  sync();

  return {
    collect: () => ({
      name: $<HTMLInputElement>('#mcp-token-name', root).value.trim(),
      scopes: [
        ...(readCheck.checked ? ['mail:read'] : []),
        ...(sendCheck.checked ? ['mail:send'] : []),
      ],
      prefixes: parsePrefixes(),
      allow_plus_tags: $<HTMLInputElement>('#mcp-token-plus-tags', root).checked,
      recipient_policy: policySelect.value,
      recipient_allowlist: $<HTMLTextAreaElement>('#mcp-recipient-allowlist', root).value
        .split(/[\n,]+/)
        .map((item) => item.trim())
        .filter(Boolean),
      send_limit_hour: Number($<HTMLInputElement>('#mcp-limit-hour', root).value) || 10,
      send_limit_day: Number($<HTMLInputElement>('#mcp-limit-day', root).value) || 30,
      expires_in_days: expiry ? Number(expiry) : null,
    }),
  };
}
