import type { SentListItem, SentListResponse } from './api-types.js';
import {
  $, ICONS, api, confirmDialog, emptyStateHtml, errorMessage, errorStateHtml, escapeHtml, fullTime,
  isUnauthorized, relTime, toast,
} from './app.js';
import { emailsView } from './emails-view.js';

// ── Sent history view ──
// Every outbound email (console compose, inbox replies, Agent MCP sends) lands in
// sent_emails, so this one list covers all of them, newest first.

const sentView = (() => {
  const LIMIT = 30;
  const PROVIDER_LABELS: Record<string, string> = {
    resend: 'Resend',
    cloudflare: 'Cloudflare Email',
  };
  let items: SentListItem[] = [];
  let nextBeforeId: number | null = null;
  let loadingMore = false;
  let seq = 0;
  let status = '';
  let prefix = '';

  const list = () => $('#sent-list');
  const state = () => $('#sent-state');
  const moreBtn = () => $<HTMLButtonElement>('#sent-load-more');

  function showList() {
    state().hidden = true;
    list().hidden = false;
  }

  function showSentState(html: string) {
    list().hidden = true;
    state().hidden = false;
    state().innerHTML = html;
    moreBtn().hidden = true;
  }

  function renderLoading() {
    showList();
    moreBtn().hidden = true;
    list().innerHTML = Array.from({ length: 6 }, (_, index) => `
      <div class="sent-row" aria-hidden="true">
        <div class="sent-summary">
          <span class="skeleton" style="width:${42 + (index % 3) * 12}%"></span>
          <span class="skeleton" style="width:28%;height:10px;margin-top:7px"></span>
        </div>
      </div>`).join('');
  }

  function queryString(beforeId?: number): string {
    const params = new URLSearchParams({ limit: String(LIMIT) });
    if (status) params.set('status', status);
    if (prefix) params.set('prefix', prefix);
    if (beforeId !== undefined) params.set('before_id', String(beforeId));
    return params.toString();
  }

  function renderPrefixOptions(prefixes: string[]) {
    const select = $<HTMLSelectElement>('#sent-prefix');
    // Keep the current choice listed even if its last email aged out of the distinct list.
    const options = prefix && !prefixes.includes(prefix) ? [prefix, ...prefixes] : prefixes;
    select.innerHTML = `<option value="">全部前缀</option>${options
      .map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`)
      .join('')}`;
    select.value = prefix;
  }

  // Reload from the newest page; called on every tab entry so a just-sent email shows up.
  async function load({ quiet = false } = {}) {
    const my = ++seq;
    if (!quiet) renderLoading();
    try {
      const result = await api<SentListResponse>(`/outbound/sent?${queryString()}`);
      if (my !== seq) return;
      if (result.prefixes) renderPrefixOptions(result.prefixes);
      items = result.data;
      nextBeforeId = result.has_more ? result.next_before_id : null;
      render();
    } catch (error) {
      if (my !== seq || isUnauthorized(error)) return;
      showSentState(errorStateHtml(errorMessage(error)));
    }
  }

  async function loadMore() {
    if (loadingMore || nextBeforeId === null) return;
    loadingMore = true;
    const my = seq;
    const button = moreBtn();
    button.disabled = true;
    button.textContent = '加载中…';
    try {
      const result = await api<SentListResponse>(`/outbound/sent?${queryString(nextBeforeId)}`);
      // A full reload started meanwhile; its result owns the list now.
      if (my !== seq) return;
      items = [...items, ...result.data];
      nextBeforeId = result.has_more ? result.next_before_id : null;
      render();
    } catch (error) {
      if (!isUnauthorized(error)) button.textContent = `加载失败：${errorMessage(error)}，点击重试`;
      button.disabled = false;
      return;
    } finally {
      loadingMore = false;
    }
  }

  function sourceLabel(item: SentListItem): string {
    if (item.agent_token_id) return `Agent · ${item.agent_token_name || `#${item.agent_token_id}`}`;
    if (item.reply_to_email_id) return '回复';
    return '控制台';
  }

  function render() {
    $('#sent-count').textContent = items.length
      ? `${nextBeforeId === null ? '共' : '已加载'} ${items.length} 封`
      : '';

    if (!items.length) {
      showSentState(status || prefix
        ? emptyStateHtml(ICONS.send, '没有匹配的发件记录', '尝试调整状态或前缀筛选')
        : emptyStateHtml(ICONS.send, '还没有发出过邮件', '从控制台写信、回复收件或 Agent 发出的邮件都会显示在这里'));
      return;
    }

    showList();
    list().innerHTML = items.map((item) => {
      const failed = item.status === 'failed';
      const snippet = String(item.text_body || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      const meta: Array<[string, string]> = [
        ['发件人', item.from_addr],
        ['收件人', item.to_addr],
        ['Reply-To', item.reply_to],
        ['发送通道', PROVIDER_LABELS[item.provider] || item.provider],
        ['Message ID', item.provider_message_id],
        ['幂等键', item.idempotency_key ?? ''],
        ['发送时间', fullTime(item.created_at)],
      ];
      const metaHtml = meta
        .filter(([, value]) => value)
        .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
        .join('');
      return `
        <details class="sent-row${failed ? ' is-failed' : ''}" data-sent-id="${item.id}">
          <summary class="sent-summary">
            <div class="sent-line">
              <span class="sent-status status-${failed ? 'failed' : 'success'}" title="${failed ? '发送失败' : '已发送'}"><i></i>${failed ? '失败' : '已发送'}</span>
              <strong class="sent-to mono" title="${escapeHtml(item.to_addr)}">${escapeHtml(item.to_addr)}</strong>
              <time class="sent-time" title="${escapeHtml(fullTime(item.created_at))}">${escapeHtml(relTime(item.created_at))}</time>
            </div>
            <div class="sent-subject">${escapeHtml(item.subject || '（无主题）')}</div>
            <div class="sent-line sent-line-sub">
              <span class="mail-prefix-tag" title="发件地址：${escapeHtml(item.from_addr)}">${escapeHtml(item.from_prefix)}</span>
              <span class="sent-source">${escapeHtml(sourceLabel(item))}</span>
              ${snippet ? `<span class="sent-snippet">${escapeHtml(snippet)}</span>` : ''}
            </div>
          </summary>
          <div class="sent-detail">
            ${item.error ? `<div class="downstream-error">${escapeHtml(item.error)}</div>` : ''}
            <dl class="log-detail-grid">${metaHtml}</dl>
            <pre class="sent-body">${escapeHtml(item.text_body || '')}</pre>
            <div class="sent-detail-bar">
              <button type="button" class="btn btn-sm" data-recompose-sent="${item.id}" title="以此邮件为基础再次编辑发送">${ICONS.edit}<span>再次编辑</span></button>
              <button type="button" class="btn btn-sm btn-danger" data-delete-sent="${item.id}" title="删除这条已发送记录">${ICONS.trash}<span>删除</span></button>
            </div>
          </div>
        </details>`;
    }).join('');

    const button = moreBtn();
    button.hidden = nextBeforeId === null;
    button.disabled = false;
    button.textContent = '加载更多';
  }

  async function removeItem(item: SentListItem) {
    const ok = await confirmDialog({
      title: '删除已发送记录',
      message: `确定删除发往 ${item.to_addr} 的已发送记录？只删除控制台中的记录，不会撤回已发出的邮件。`,
    });
    if (!ok) return;
    try {
      await api(`/outbound/sent/${item.id}`, { method: 'DELETE' });
      // Drop it locally instead of reloading, so the before_id cursor and the
      // rows already paged in stay put.
      items = items.filter((entry) => entry.id !== item.id);
      if (items.length) render();
      else void load();
      toast('已发送记录已删除', 'success');
    } catch (err) {
      if (!isUnauthorized(err)) toast(`删除失败：${errorMessage(err)}`, 'error');
    }
  }

  function init() {
    $('#sent-refresh').addEventListener('click', () => load());
    $('#sent-status').addEventListener('change', (event) => {
      status = (event.target as HTMLSelectElement).value;
      load();
    });
    $('#sent-prefix').addEventListener('change', (event) => {
      prefix = (event.target as HTMLSelectElement).value;
      load();
    });
    moreBtn().addEventListener('click', () => loadMore());
    list().addEventListener('click', (event) => {
      const target = event.target as Element;
      const deleteBtn = target.closest<HTMLElement>('[data-delete-sent]');
      if (deleteBtn) {
        const item = items.find((entry) => String(entry.id) === deleteBtn.dataset.deleteSent);
        if (item) void removeItem(item);
        return;
      }
      const btn = target.closest<HTMLElement>('[data-recompose-sent]');
      if (!btn) return;
      const item = items.find((entry) => String(entry.id) === btn.dataset.recomposeSent);
      if (!item) return;
      emailsView.openComposeModal({
        initialPrefix: item.from_prefix,
        initialTo: item.to_addr,
        initialSubject: item.subject,
        initialText: item.text_body || '',
        // The new send lands at the top of this list, so pull it in quietly.
        onSent: () => { void load({ quiet: true }); },
      });
    });
    state().addEventListener('click', (event) => {
      if ((event.target as Element).closest('[data-retry]')) load();
    });
  }

  return { load, init };
})();

export { sentView };
