import type {
  DownstreamListResponse, EmailDetail, EmailListResponse, EmailSummary, OutboundContext, SendEmailResponse,
  SentEmailRecord, UnreadCountResponse,
} from './api-types.js';
import { $, ICONS, announce, api, barkEndpointOptions, barkEndpoints, closeModal, confirmDialog, copyText } from './app.js';
import { debounce, emptyStateHtml, errorDetails, errorMessage, errorStateHtml, escapeHtml, extractCode } from './app.js';
import { formatBytes, fullTime, getToken, isUnauthorized, loadDestinationCatalogs, loadTelegramBotCatalog } from './app.js';
import { openModal, relTime, showState, showTable, switchTab, telegramBotOptions, telegramBots, toast } from './app.js';
import { buildEmailPreviewDocument, fitPreviewFrame, observePreviewImages } from './email-preview.js';
import { BLOCK_REMOTE_CONTENT_KEY } from './storage.js';

// ── Emails view (Master-Detail minimalist webmail) ──

const AVATAR_TONES = ['violet', 'blue', 'teal', 'emerald', 'amber', 'rose', 'indigo', 'cyan'];

function senderIdentity(address: string) {
  const raw = String(address || '').trim();
  const at = raw.lastIndexOf('@');
  const local = at > 0 ? raw.slice(0, at) : raw;
  const domain = at > 0 ? raw.slice(at + 1).toLowerCase() : '';
  const seed = domain || raw.toLowerCase();
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  const tone = AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];

  const domainLabel = domain.split('.')[0] || '';
  const genericLocal = /^(?:no-?reply|noreply|notification|notifications|notify|mail|mailer|info|support|hello|team|admin|service|billing|updates?|news|alert|alerts|security|postmaster|bounce)$/i.test(local);
  const displaySource = (genericLocal && domainLabel) ? domainLabel : (local || domain || '?');
  const initialMatch = displaySource.match(/[a-zA-Z0-9\u4e00-\u9fff]/);
  const initial = (initialMatch ? initialMatch[0] : '?').toUpperCase();

  return {
    address: raw || '未知发件人',
    local,
    domain,
    initial,
    tone,
  };
}

function looksCssPolluted(text: string) {
  if (!text) return false;
  return /@media\s*\(|box-sizing\s*:|prefers-color-scheme\s*:|mso-hide\s*:/i.test(text);
}

function emailDomain(address: string) {
  const raw = String(address || '').trim();
  const at = raw.lastIndexOf('@');
  return at > 0 && at < raw.length - 1 ? raw.slice(at + 1).toLowerCase() : '';
}

function replySubject(subject: string) {
  const value = String(subject || '').trim() || '（无主题）';
  return /^re:\s*/i.test(value) ? value : `Re: ${value}`;
}

function buildReplyQuote(email: EmailDetail, readablePlainText: string) {
  const author = email.reply_to_addr || email.from_addr || '发件人';
  const header = `在 ${fullTime(email.created_at)}，${author} 写道：`;
  const snippet = String(readablePlainText || '').trim().slice(0, 2000);
  const quoted = snippet
    ? snippet.split(/\r?\n/).map((line) => `> ${line}`).join('\n')
    : '> （无正文）';
  return `\n\n${header}\n${quoted}`;
}

function readBlockRemotePref() {
  try {
    return localStorage.getItem(BLOCK_REMOTE_CONTENT_KEY) === '1';
  } catch {
    return false;
  }
}

function writeBlockRemotePref(blocked: boolean) {
  try {
    if (blocked) localStorage.setItem(BLOCK_REMOTE_CONTENT_KEY, '1');
    else localStorage.removeItem(BLOCK_REMOTE_CONTENT_KEY);
  } catch {
    // Ignore storage errors
  }
}

function parseInboxSearch(raw: string): { prefix: string; q: string } {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  let prefix = '';
  const rest: string[] = [];
  for (const token of tokens) {
    const match = token.match(/^prefix:([a-zA-Z0-9._+-]+|\*)$/i);
    if (match && !prefix) {
      prefix = match[1].toLowerCase();
    } else {
      rest.push(token);
    }
  }
  return { prefix, q: rest.join(' ') };
}

// Keep in sync with the initial markup in index.html.
const EMPTY_READER_HTML = `
  <div class="reader-empty">
    <span class="reader-empty-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2.5"/><path d="m2 7 8.97 5.7a2 2 0 0 0 2.06 0L22 7"/></svg>
    </span>
    <p>选择一封邮件查看正文</p>
    <span>支持 <kbd>↑</kbd> <kbd>↓</kbd> 或 <kbd>j</kbd> <kbd>k</kbd> 切换，按 <kbd>?</kbd> 查看快捷键</span>
  </div>`;

// What a compose modal starts from: blank, prefilled from the inbox, or a
// reply to the open message.
interface ComposeOptions {
  initialPrefix?: string;
  initialTo?: string;
  initialSubject?: string;
  initialText?: string;
  replyToEmail?: EmailDetail | null;
  // Receives the stored record, also when a failed send was still recorded.
  onSent?: ((sent: SentEmailRecord | null) => void) | null;
}

// GET /outbound/context as the compose form keeps it; `loaded` stays false
// until that request answers.
interface ComposeContext extends Omit<OutboundContext, 'provider'> {
  loaded: boolean;
}

const emailsView = (() => {
  let page = 1;
  let searchQuery = '';
  let unreadOnly = false;
  let batchMode = false;
  const selectedBatchIds = new Set<string>();
  let lastUnreadCount = 0;
  let lastPolledAt = 0;
  let seq = 0;
  let detailSeq = 0;
  let selectedId: string | null = null;
  let openEmailDetail: EmailDetail | null = null;
  let currentList: EmailSummary[] = [];
  let cleanupReader: (() => void) | null = null;
  const byId = new Map<string, EmailSummary>();
  const LIMIT = 20;

  const shellEl = () => $('#inbox-shell');
  const listEl = () => $('#emails-list');
  const stateEl = () => $('#emails-state');
  const readerEl = () => $('#email-reader');
  const deliveryEl = () => $('#email-delivery');
  // At >= 1440px the delivery pane docks as a third column; below that it is an
  // overlay sheet (see style.css), so it starts closed there.
  const dockedDelivery = window.matchMedia('(min-width: 1440px)');
  let deliveryOpen = dockedDelivery.matches;
  // Phones show the list and the reader one at a time on the page scroll, so
  // remember where the list was to restore it when going back.
  const phoneLayout = window.matchMedia('(max-width: 767px)');
  let listScrollY = 0;

  function disposeReader() {
    openEmailDetail = null;
    if (cleanupReader) {
      cleanupReader();
      cleanupReader = null;
    }
  }

  function clearSelection() {
    disposeReader();
    selectedId = null;
    shellEl()?.classList.remove('has-selection', 'has-delivery');
    listEl()?.querySelectorAll('.mail-row.is-selected').forEach((row) => {
      row.classList.remove('is-selected');
      row.removeAttribute('aria-current');
    });
    if (readerEl()) readerEl().innerHTML = EMPTY_READER_HTML;
    if (deliveryEl()) {
      deliveryEl().hidden = true;
      deliveryEl().innerHTML = '';
    }
  }

  function backToList() {
    const hadSelection = selectedId !== null;
    clearSelection();
    if (hadSelection && phoneLayout.matches) {
      window.scrollTo?.({ top: listScrollY, behavior: 'instant' });
    }
  }

  function syncSelectedRowHighlight() {
    listEl()?.querySelectorAll<HTMLElement>('.mail-row[data-id]').forEach((row) => {
      const active = selectedId !== null && row.dataset.id === String(selectedId);
      row.classList.toggle('is-selected', active);
      if (active) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    });
  }

  function renderInboxSkeleton(rows = 7) {
    listEl().innerHTML = Array.from({ length: rows }, () => `
      <div class="mail-row mail-row-skeleton" aria-hidden="true">
        <span class="skeleton mail-avatar-skeleton"></span>
        <div class="mail-row-body">
          <div class="mail-row-top">
            <span class="skeleton" style="width:130px"></span>
            <span class="skeleton" style="width:46px"></span>
          </div>
          <span class="skeleton" style="width:74%;height:13px"></span>
          <span class="skeleton" style="width:88%;height:11px"></span>
        </div>
      </div>
    `).join('');
  }

  function renderUnreadCount(count: number) {
    const total = Math.max(0, Number(count) || 0);
    lastUnreadCount = total;
    const badge = $('#inbox-unread-count');
    const tab = $('[data-tab="emails"]');
    badge.textContent = total > 99 ? '99+' : String(total);
    badge.title = total > 0 ? `${total} 封未读邮件` : '';
    badge.hidden = total === 0;
    tab.setAttribute('aria-label', total > 0 ? `收件箱，${total} 封未读` : '收件箱');
    const markAllBtn = document.querySelector<HTMLButtonElement>('#emails-mark-all-read');
    if (markAllBtn) markAllBtn.hidden = total === 0;
  }

  function syncBatchBar() {
    const bar = document.querySelector<HTMLElement>('#emails-batch-bar');
    const toggle = document.querySelector<HTMLButtonElement>('#emails-batch-toggle');
    const selectAll = document.querySelector<HTMLInputElement>('#emails-select-all');
    const countEl = document.querySelector<HTMLElement>('#emails-selected-count');
    const deleteBtn = document.querySelector<HTMLButtonElement>('#emails-batch-delete');
    const active = batchMode;
    if (toggle) toggle.setAttribute('aria-pressed', String(active));
    if (!bar) return;
    bar.hidden = !active;
    if (!active) return;

    const count = selectedBatchIds.size;
    if (countEl) countEl.textContent = `已选 ${count} 封`;
    if (deleteBtn) deleteBtn.disabled = count === 0;
    if (selectAll) {
      const pageIds = currentList.map((e) => String(e.id));
      const checkedOnPage = pageIds.filter((id) => selectedBatchIds.has(id)).length;
      selectAll.checked = pageIds.length > 0 && checkedOnPage === pageIds.length;
      selectAll.indeterminate = checkedOnPage > 0 && checkedOnPage < pageIds.length;
    }
  }

  async function loadUnreadCount() {
    try {
      const result = await api<UnreadCountResponse>('/emails/unread-count');
      renderUnreadCount(result.unread_count);
    } catch (error) {
      if (!isUnauthorized(error)) {
        console.error('Failed to load unread email count', error);
      }
    }
  }

  async function load({ quiet = false }: { quiet?: boolean } = {}) {
    const my = ++seq;
    lastPolledAt = Date.now();
    showTable(stateEl(), listEl());
    if (!quiet && !currentList.length) {
      $('#emails-pagination').hidden = true;
      renderInboxSkeleton();
    }

    let res: EmailListResponse;
    try {
      const parsed = parseInboxSearch(searchQuery);
      let url = `/emails?page=${page}&limit=${LIMIT}`;
      if (parsed.prefix) url += `&prefix=${encodeURIComponent(parsed.prefix)}`;
      if (parsed.q) url += `&q=${encodeURIComponent(parsed.q)}`;
      if (unreadOnly) url += '&unread=1';
      res = await api<EmailListResponse>(url);
    } catch (err) {
      if (my !== seq || isUnauthorized(err)) return;
      if (!quiet || !currentList.length) {
        listEl().innerHTML = '';
        showState(stateEl(), listEl(), errorStateHtml(errorMessage(err)));
      }
      return;
    }
    if (my !== seq) return;
    render(res);
  }

  function render({ data, total, unread_count: unreadCount, page: cur, limit }: EmailListResponse) {
    byId.clear();
    currentList = data || [];
    $('#email-count').textContent = total > 0 ? `共 ${total} 封` : '';
    renderUnreadCount(unreadCount);

    if (!currentList.length) {
      listEl().innerHTML = '';
      $('#emails-pagination').hidden = true;
      syncBatchBar();
      const emptyTitle = unreadOnly
        ? (searchQuery ? `没有匹配 “${searchQuery}” 的未读邮件` : '所有邮件均已读')
        : (searchQuery ? `没有匹配 “${searchQuery}” 的邮件` : '暂无邮件');
      const emptySub = unreadOnly
        ? '切换到「全部」可查看历史邮件'
        : (searchQuery ? '支持搜索主题、发件人、正文或使用 prefix:前缀 精确筛选' : '收到的邮件会自动出现在这里');
      showState(stateEl(), listEl(), emptyStateHtml(ICONS.inbox, emptyTitle, emptySub));
      clearSelection();
      return;
    }

    showTable(stateEl(), listEl());
    for (const e of currentList) byId.set(String(e.id), e);

    listEl().innerHTML = currentList.map((e) => {
      const code = extractCode(e);
      const snippet = (e.snippet || '').trim();
      const isSelected = selectedId !== null && String(e.id) === String(selectedId);
      const isBatchChecked = batchMode && selectedBatchIds.has(String(e.id));
      const sender = senderIdentity(e.from_addr);
      const codeChip = code
        ? `<button type="button" class="code-chip" data-copy-code="${escapeHtml(code)}" title="点击复制验证码">${ICONS.key}${escapeHtml(code)}</button>`
        : '';
      const attachmentBadge = (e.attachment_count ?? 0) > 0
        ? `<span class="mail-attachment-badge" title="含 ${e.attachment_count} 个附件">${ICONS.paperclip}${e.attachment_count}</span>`
        : '';
      const checkboxHtml = batchMode
        ? `<input type="checkbox" class="mail-row-check" data-batch-check="${e.id}" ${isBatchChecked ? 'checked' : ''} aria-label="选择邮件：${escapeHtml(e.subject || '无主题')}">`
        : '';
      return `
        <article class="mail-row${e.is_read ? '' : ' is-unread'}${isSelected ? ' is-selected' : ''}${batchMode ? ' is-batch-mode' : ''}" data-id="${e.id}" role="listitem" tabindex="0" ${isSelected ? 'aria-current="true"' : ''} aria-label="${e.is_read ? '' : '未读邮件：'}${escapeHtml(e.subject || '无主题')}">
          ${checkboxHtml}
          <span class="mail-avatar tone-${sender.tone}" aria-hidden="true">${escapeHtml(sender.initial)}</span>
          <div class="mail-row-body">
            <div class="mail-row-top">
              <span class="unread-dot" aria-hidden="true"></span>
              <span class="sr-only">${e.is_read ? '已读' : '未读'}</span>
              <span class="mail-sender" title="${escapeHtml(e.from_addr)}">${escapeHtml(e.from_addr)}</span>
              <time class="mail-time" title="${escapeHtml(fullTime(e.created_at))}">${escapeHtml(relTime(e.created_at))}</time>
            </div>
            <div class="mail-row-subject">
              <span class="subject-text">${escapeHtml(e.subject || '（无主题）')}</span>
              ${attachmentBadge}
              ${codeChip}
            </div>
            <div class="mail-row-bottom">
              <span class="mail-prefix-tag" title="收件地址：${escapeHtml(e.to_addr)}">${escapeHtml(e.to_prefix)}</span>
              ${snippet ? `<span class="mail-row-snippet">${escapeHtml(snippet)}</span>` : ''}
            </div>
          </div>
          <div class="mail-row-actions">
            <button type="button" class="icon-btn danger" data-del="${e.id}" title="删除邮件" aria-label="删除邮件">${ICONS.trash}</button>
          </div>
        </article>`;
    }).join('');

    const totalPages = Math.max(1, Math.ceil(total / limit));
    $('#emails-pagination').hidden = totalPages <= 1;
    $('#page-info').textContent = `${cur} / ${totalPages}`;
    $<HTMLButtonElement>('#page-prev').disabled = cur <= 1;
    $<HTMLButtonElement>('#page-next').disabled = cur >= totalPages;
    syncBatchBar();

    if (selectedId !== null && !byId.has(String(selectedId))) {
      const keepDesktopSelection = !phoneLayout.matches && openEmailDetail && String(openEmailDetail.id) === selectedId;
      if (!keepDesktopSelection) clearSelection();
      else syncSelectedRowHighlight();
    }
  }

  function renderDetail(email: EmailDetail) {
    disposeReader();
    openEmailDetail = email;
    const container = readerEl();
    const deliveryPane = deliveryEl();
    if (!container || !deliveryPane) return;

    const code = extractCode(email);
    const sender = senderIdentity(email.from_addr);
    const hasHtml = Boolean(email.html_body);
    const hasRaw = Boolean(email.raw_body);
    let blockRemote = readBlockRemotePref();
    let preview = hasHtml ? buildEmailPreviewDocument(email.html_body, { allowRemote: !blockRemote }) : null;
    const readablePlainText = (email.text_body && !looksCssPolluted(email.text_body))
      ? email.text_body
      : (preview?.plainText || email.text_body || '（正文为空）');

    let activeFormat = hasHtml ? 'html' : 'text';

    const formatSwitch = `
      <div class="body-format-switch reader-format-switch" role="tablist" aria-label="正文格式">
        ${hasHtml ? '<button type="button" class="format-tab active" data-format="html" role="tab" aria-selected="true">HTML</button>' : ''}
        <button type="button" class="format-tab ${hasHtml ? '' : 'active'}" data-format="text" role="tab" aria-selected="${hasHtml ? 'false' : 'true'}">纯文本</button>
        <button type="button" class="format-tab" data-format="raw" role="tab" aria-selected="false">Raw</button>
      </div>`;

    const remoteBtnHtml = (hasHtml && preview?.hasExternalContent) ? `
      <button type="button" class="icon-btn reader-remote-btn${blockRemote ? ' is-blocked' : ''}" data-act="toggle-remote"
        title="${blockRemote ? '当前已屏蔽外部图片与样式，点击加载' : (preview.strippedTrackers ? `已加载外部内容，并自动拦截 ${preview.strippedTrackers} 个追踪像素；点击可切换屏蔽外链` : '已加载外部图片与样式，点击可切换屏蔽外链')}"
        aria-label="切换外部图片与样式加载">
        ${ICONS.shield}
      </button>` : '';

    const aiSummary = String(email.ai_summary || '').trim();
    const aiSummaryHtml = aiSummary ? `
      <section class="reader-ai-summary" aria-label="AI 摘要">
        <span class="ai-summary-badge">${ICONS.sparkles}<span>AI 摘要</span></span>
        <p>${escapeHtml(aiSummary)}</p>
      </section>` : '';

    const attachments = Array.isArray(email.attachments) ? email.attachments : [];
    const attachmentTotal = Math.max(Number(email.attachment_count) || 0, attachments.length);
    const attachmentsHtml = attachmentTotal > 0 ? `
      <section class="reader-attachments" aria-label="原邮件附件">
        <div class="reader-attachments-head">
          <strong>${ICONS.paperclip}<span>原邮件包含 ${attachmentTotal} 个附件</span></strong>
          <span>控制台仅索引附件元信息；自动转发至邮箱时 8 MB 内附件已随信透传</span>
        </div>
        ${attachments.length ? `
        <div class="reader-attachment-chips">
          ${attachments.map((att) => `
            <span class="attachment-chip" title="${escapeHtml(att.mime_type)} · ${escapeHtml(formatBytes(att.size))}">
              <span class="attachment-chip-name">${escapeHtml(att.filename)}</span>
              <span class="attachment-chip-meta">${escapeHtml(formatBytes(att.size))}${att.disposition === 'inline' ? ' · 内嵌' : ''}</span>
            </span>`).join('')}
        </div>` : ''}
      </section>` : '';

    const privacyBannerHtml = (hasHtml && preview?.hasExternalContent) ? `
      <div class="reader-privacy-banner" data-privacy-banner ${blockRemote ? '' : 'hidden'}>
        <span class="reader-privacy-banner-text">${ICONS.shield}<span>已按隐私设置屏蔽外部图片与样式</span></span>
        <div class="reader-privacy-banner-actions">
          <button type="button" class="btn btn-sm" data-act="allow-remote-once">本次加载</button>
          <button type="button" class="btn btn-sm btn-ghost" data-act="always-allow-remote">始终允许</button>
        </div>
      </div>` : '';

    const readBtnLabel = email.is_read ? '标为未读' : '标为已读';
    container.innerHTML = `
      <div class="reader-bar">
        <div class="reader-bar-top">
          <button type="button" class="btn btn-sm btn-ghost reader-back-btn" data-act="back-list">
            ${ICONS.chevronLeft}<span>收件箱</span>
          </button>
          <div class="reader-bar-actions">
            <button type="button" class="btn btn-sm reader-reply-btn" data-act="reply" title="回复邮件（r）">
              ${ICONS.reply}<span>回复</span>
            </button>
            <button type="button" class="icon-btn" data-act="toggle-read" title="${readBtnLabel}（u）" aria-label="${readBtnLabel}">${email.is_read ? ICONS.mail : ICONS.mailOpen}</button>
            <button type="button" class="icon-btn" data-act="download-eml" title="${hasRaw ? '导出 .eml 原始邮件' : '此历史邮件未保存原始源码'}" aria-label="导出 .eml 原始邮件" ${hasRaw ? '' : 'disabled'}>${ICONS.download}</button>
            <button type="button" class="icon-btn" data-act="copy-body" title="复制正文" aria-label="复制正文">${ICONS.copy}</button>
            <button type="button" class="icon-btn danger" data-act="delete" title="删除邮件（#）" aria-label="删除邮件">${ICONS.trash}</button>
            <button type="button" class="btn btn-sm reader-drawer-toggle${deliveryOpen ? ' active' : ''}" data-act="toggle-drawer" aria-expanded="${deliveryOpen}">
              <span class="drawer-status-dot" data-drawer-dot hidden></span>
              <span>投递</span>
              <span class="drawer-count" data-downstream-count hidden>0</span>
            </button>
          </div>
        </div>
        <div class="reader-bar-sub">
          ${formatSwitch}
          <div class="reader-bar-tools">
            ${code ? `
            <button type="button" class="code-chip reader-code-pill" data-act="copy-code" title="点击复制验证码">
              ${ICONS.key}<span>${escapeHtml(code)}</span>
            </button>` : ''}
            ${remoteBtnHtml}
          </div>
        </div>
      </div>

      <div class="reader-content">
        <header class="reader-mail-header">
          <h2 class="reader-subject">${escapeHtml(email.subject || '（无主题）')}</h2>
          <div class="reader-sender-row">
            <span class="mail-avatar tone-${sender.tone}" aria-hidden="true">${escapeHtml(sender.initial)}</span>
            <div class="reader-sender-meta">
              <div class="reader-sender-primary">
                <strong title="${escapeHtml(email.from_addr)}">${escapeHtml(email.from_addr)}</strong>
                <time title="${escapeHtml(fullTime(email.created_at))}">${escapeHtml(fullTime(email.created_at))}</time>
              </div>
              <div class="reader-sender-secondary">
                <span>发送至 ${escapeHtml(email.to_addr)}</span>
              </div>
            </div>
          </div>
        </header>

        ${aiSummaryHtml}
        ${attachmentsHtml}

        ${email.body_truncated ? `
        <div class="body-warning reader-inline-warning" role="status">
          ${ICONS.alert}<span>正文超过存储上限，以下内容已截断。</span>
        </div>` : ''}

        <div class="reader-surface">
          ${privacyBannerHtml}
          ${hasHtml ? `
          <div class="reader-html-wrap" data-format-panel="html">
            <iframe
              class="email-preview-frame"
              data-email-preview
              title="HTML 邮件正文"
              sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
              referrerpolicy="no-referrer"
            ></iframe>
          </div>` : ''}
          <div class="detail-body email-plain-body" data-format-panel="text" ${hasHtml ? 'hidden' : ''}>${escapeHtml(readablePlainText)}</div>
          <div class="email-raw-panel" data-format-panel="raw" hidden>
            ${email.raw_truncated ? `
            <div class="body-warning" role="status">
              ${ICONS.alert}<span>Raw 源码超过 256 KiB，以下内容已截断。</span>
            </div>` : ''}
            ${hasRaw
              ? `<pre class="email-raw-body">${escapeHtml(email.raw_body)}</pre>`
              : `<div class="raw-unavailable">${ICONS.alert}<span>此历史邮件未保存原始源码；新收到的邮件会自动保留 Raw。</span></div>`}
          </div>
        </div>
      </div>
    `;

    deliveryPane.innerHTML = `
      <div class="drawer-head">
        <strong>投递与操作</strong>
        <button type="button" class="icon-btn" data-act="close-drawer" title="收起侧栏" aria-label="收起侧栏">${ICONS.close}</button>
      </div>
      <div class="drawer-scroll">
        ${code ? `
        <div class="sidebar-section">
          <div class="sidebar-section-head"><h3>验证码</h3></div>
          <div class="code-banner">
            <span class="code-banner-icon">${ICONS.key}</span>
            <span class="code-value">${escapeHtml(code)}</span>
            <button type="button" class="btn btn-sm" data-act="copy-code">${ICONS.copy} 复制</button>
          </div>
        </div>` : ''}

        <div class="sidebar-section">
          <div class="sidebar-section-head">
            <h3>投递记录</h3>
            <span class="downstream-refresh-label" data-downstream-updated>同步中</span>
          </div>
          <div class="downstream-list" data-downstream-list aria-live="polite">
            <div class="downstream-loading"><span class="spinner" aria-hidden="true"></span>正在读取投递记录…</div>
          </div>
        </div>

        <div class="sidebar-section sidebar-divider" data-reply-section hidden>
          <div class="sidebar-section-head">
            <h3>回复记录</h3>
            <span class="downstream-refresh-label" data-reply-count></span>
          </div>
          <div class="downstream-list" data-reply-list aria-live="polite"></div>
        </div>

        <div class="sidebar-section sidebar-divider">
          <div class="sidebar-section-head"><h3>快捷操作</h3></div>
          <div class="dispatch-picker" role="group" aria-label="选择邮件操作">
            <button type="button" class="dispatch-btn" data-act="reply">
              <span class="dispatch-btn-icon channel-reply">${ICONS.reply}</span>
              <span>回复邮件</span>
            </button>
            <button type="button" class="dispatch-btn" data-act="forward" aria-expanded="false">
              <span class="dispatch-btn-icon channel-forward">${ICONS.mail}</span>
              <span>转发邮箱</span>
            </button>
            <button type="button" class="dispatch-btn" data-act="telegram" aria-expanded="false">
              <span class="dispatch-btn-icon channel-telegram">${ICONS.send}</span>
              <span>Telegram</span>
            </button>
            <button type="button" class="dispatch-btn" data-act="bark" aria-expanded="false">
              <span class="dispatch-btn-icon channel-bark">B</span>
              <span>Bark</span>
            </button>
          </div>

          <form class="dispatch-editor" data-forward-form hidden novalidate>
            <div class="quick-downstream-heading">
              <div>
                <strong>转发到邮箱</strong>
                <span>使用已保存的正文，不包含原邮件附件。</span>
              </div>
              <button type="button" class="icon-btn" data-act="cancel-forward" title="取消" aria-label="取消转发">${ICONS.close}</button>
            </div>
            <div class="quick-downstream-row">
              <input name="to" type="email" maxlength="254" placeholder="recipient@example.com" autocomplete="email" required aria-label="转发收件邮箱">
              <button type="submit" class="btn btn-primary btn-sm">
                <span class="spinner hidden" aria-hidden="true"></span>
                <span data-forward-label>发送</span>
              </button>
            </div>
            <div class="downstream-create-error" data-forward-error role="alert" hidden></div>
          </form>

          <form class="dispatch-editor dispatch-telegram" data-telegram-form hidden novalidate>
            <div class="quick-downstream-heading">
              <div>
                <strong>推送到 Telegram</strong>
                <span>行为与自动推送一致，包含精简摘要与验证码识别结果。</span>
              </div>
              <button type="button" class="icon-btn" data-act="cancel-telegram" title="取消" aria-label="取消 Telegram 推送">${ICONS.close}</button>
            </div>
            <div class="dispatch-stack-fields">
              <label class="field">
                <span class="field-label">发送 Bot</span>
                <select name="bot_id" required aria-label="发送 Bot">${telegramBotOptions()}</select>
              </label>
              <label class="field">
                <span class="field-label">Chat ID</span>
                <input name="chat_id" type="text" placeholder="-1001234567890" autocomplete="off" spellcheck="false" required aria-label="Telegram Chat ID">
              </label>
              <button type="submit" class="btn btn-primary btn-sm btn-block">
                <span class="spinner hidden" aria-hidden="true"></span>
                <span data-telegram-label>推送</span>
              </button>
            </div>
            <div class="downstream-create-error" data-telegram-error role="alert" hidden></div>
          </form>

          <form class="dispatch-editor dispatch-bark" data-bark-form hidden novalidate>
            <div class="quick-downstream-heading">
              <div>
                <strong>推送到 Bark</strong>
                <span>包含邮件摘要与验证码识别结果。</span>
              </div>
              <button type="button" class="icon-btn" data-act="cancel-bark" title="取消" aria-label="取消 Bark 推送">${ICONS.close}</button>
            </div>
            <div class="dispatch-stack-fields">
              <label class="field">
                <span class="field-label">Bark 目标</span>
                <select name="endpoint_id" required>${barkEndpointOptions()}</select>
              </label>
              <button type="submit" class="btn btn-primary btn-sm btn-block">
                <span class="spinner hidden" aria-hidden="true"></span>
                <span data-bark-label>推送</span>
              </button>
            </div>
            <div class="downstream-create-error" data-bark-error role="alert" hidden></div>
          </form>
        </div>

        <div class="sidebar-section sidebar-divider">
          <div class="sidebar-section-head"><h3>邮件信息</h3></div>
          <dl class="reader-meta-drawer">
            <dt>发件人</dt><dd>${escapeHtml(email.from_addr)}</dd>
            ${email.envelope_from && email.envelope_from !== email.from_addr ? `<dt>信封</dt><dd title="SMTP 信封发件人（退信地址）">${escapeHtml(email.envelope_from)}</dd>` : ''}
            <dt>收件人</dt><dd>${escapeHtml(email.to_addr)}</dd>
            <dt>前缀</dt><dd>${escapeHtml(email.to_prefix)}</dd>
            <dt>时间</dt><dd>${escapeHtml(fullTime(email.created_at))}</dd>
          </dl>
        </div>
      </div>
    `;

    $('[data-act="back-list"]', container).addEventListener('click', backToList);

    const toggleReadBtn = $<HTMLButtonElement>('[data-act="toggle-read"]', container);
    function syncReadButtonState(isRead: boolean) {
      email.is_read = isRead;
      const summary = byId.get(String(email.id));
      if (summary) summary.is_read = isRead;
      const label = isRead ? '标为未读' : '标为已读';
      toggleReadBtn.innerHTML = isRead ? ICONS.mail : ICONS.mailOpen;
      toggleReadBtn.title = `${label}（u）`;
      toggleReadBtn.setAttribute('aria-label', label);
      const row = listEl()?.querySelector(`.mail-row[data-id="${email.id}"]`);
      if (row) {
        row.classList.toggle('is-unread', !isRead);
        row.setAttribute('aria-label', `${isRead ? '' : '未读邮件：'}${email.subject || '无主题'}`);
        const srState = row.querySelector('.sr-only');
        if (srState) srState.textContent = isRead ? '已读' : '未读';
      }
    }
    toggleReadBtn.addEventListener('click', async () => {
      if (toggleReadBtn.disabled) return;
      const nextRead = !email.is_read;
      toggleReadBtn.disabled = true;
      try {
        const res = await api<UnreadCountResponse>(`/emails/${email.id}/read`, {
          method: 'PATCH',
          body: JSON.stringify({ is_read: nextRead }),
        });
        syncReadButtonState(nextRead);
        renderUnreadCount(res.unread_count);
        toast(nextRead ? '已标为已读' : '已标为未读', 'info');
      } catch (error) {
        if (!isUnauthorized(error)) toast(`操作失败：${errorMessage(error)}`, 'error');
      } finally {
        toggleReadBtn.disabled = false;
      }
    });

    const downloadEmlBtn = $<HTMLButtonElement>('[data-act="download-eml"]', container);
    downloadEmlBtn.addEventListener('click', async () => {
      if (!hasRaw || downloadEmlBtn.disabled) return;
      downloadEmlBtn.disabled = true;
      try {
        const res = await fetch(`/api/emails/${email.id}/raw`, {
          headers: { 'Authorization': `Bearer ${getToken()}` },
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = `mailcast-${email.id}.eml`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        toast('已导出 .eml 原始邮件', 'success');
      } catch (error) {
        toast(`导出失败：${errorMessage(error)}`, 'error');
      } finally {
        downloadEmlBtn.disabled = false;
      }
    });

    const copyBtn = $<HTMLButtonElement>('[data-act="copy-body"]', container);
    copyBtn.addEventListener('click', () => {
      if (activeFormat === 'raw') {
        copyText(email.raw_body || '', 'Raw');
        return;
      }
      copyText(readablePlainText, '正文');
    });

    // The copy-code buttons are only rendered when a code was found.
    if (code) {
      for (const root of [container, deliveryPane]) {
        root.querySelectorAll('[data-act="copy-code"]').forEach((btn) => {
          btn.addEventListener('click', () => copyText(code, '验证码'));
        });
      }
    }

    $('[data-act="delete"]', container).addEventListener('click', () => remove(email));

    const drawerToggle = $('[data-act="toggle-drawer"]', container);
    function setDeliveryOpen(next: boolean) {
      deliveryOpen = next;
      deliveryPane.hidden = !next;
      shellEl()?.classList.toggle('has-delivery', next);
      drawerToggle.classList.toggle('active', next);
      drawerToggle.setAttribute('aria-expanded', String(next));
      if (activeFormat === 'html') requestAnimationFrame(layoutPreview);
    }
    // Only the docked column carries over between messages; the overlay sheet
    // must not pop open again every time another message is opened.
    setDeliveryOpen(deliveryOpen && dockedDelivery.matches);
    drawerToggle.addEventListener('click', () => setDeliveryOpen(!deliveryOpen));
    $('[data-act="close-drawer"]', deliveryPane).addEventListener('click', () => setDeliveryOpen(false));

    // The frame is same-origin (sandbox allow-same-origin) only so the parent can measure
    // the email and size/fit it cleanly. That is safe solely because scripts stay
    // disabled: never add allow-scripts to that sandbox, or email content could reach
    // the console's session.
    const previewFrame = container.querySelector<HTMLIFrameElement>('[data-email-preview]');
    function layoutPreview() {
      if (!previewFrame || !previewFrame.isConnected) return;
      fitPreviewFrame(previewFrame);
    }
    if (previewFrame && preview) {
      previewFrame.addEventListener('load', () => {
        layoutPreview();
        observePreviewImages(previewFrame, layoutPreview);
      });
      previewFrame.srcdoc = preview.srcdoc;
      window.addEventListener('resize', layoutPreview);
    }

    const remoteToggle = container.querySelector<HTMLElement>('[data-act="toggle-remote"]');
    const privacyBanner = container.querySelector<HTMLElement>('[data-privacy-banner]');
    function applyRemoteState(nextBlocked: boolean, { persist = true, silent = false } = {}) {
      if (!previewFrame) return;
      blockRemote = nextBlocked;
      if (persist) writeBlockRemotePref(blockRemote);
      preview = buildEmailPreviewDocument(email.html_body, { allowRemote: !blockRemote });
      previewFrame.srcdoc = preview.srcdoc;
      if (remoteToggle) {
        remoteToggle.classList.toggle('is-blocked', blockRemote);
        remoteToggle.title = blockRemote
          ? '当前已屏蔽外部图片与样式，点击加载'
          : (preview.strippedTrackers
            ? `已加载外部内容，并自动拦截 ${preview.strippedTrackers} 个追踪像素；点击可切换屏蔽外链`
            : '已加载外部图片与样式，点击可切换屏蔽外链');
      }
      if (privacyBanner) privacyBanner.hidden = !blockRemote || activeFormat !== 'html';
      if (!silent) toast(blockRemote ? '已屏蔽外部图片与样式' : '已加载外部图片与样式', 'info');
    }
    if (remoteToggle && previewFrame) {
      remoteToggle.addEventListener('click', () => applyRemoteState(!blockRemote));
    }
    container.querySelector('[data-act="allow-remote-once"]')?.addEventListener('click', () => {
      applyRemoteState(false, { persist: false });
    });
    container.querySelector('[data-act="always-allow-remote"]')?.addEventListener('click', () => {
      applyRemoteState(false, { persist: true });
    });

    container.querySelectorAll<HTMLElement>('[data-format]').forEach((button) => {
      button.addEventListener('click', () => {
        const format = button.dataset.format ?? '';
        activeFormat = format;
        container.querySelectorAll<HTMLElement>('[data-format]').forEach((tab) => {
          const active = tab.dataset.format === format;
          tab.classList.toggle('active', active);
          tab.setAttribute('aria-selected', String(active));
        });
        container.querySelectorAll<HTMLElement>('[data-format-panel]').forEach((panel) => {
          panel.hidden = panel.dataset.formatPanel !== format;
        });
        const copyLabel = format === 'raw' ? '复制 Raw' : '复制正文';
        copyBtn.title = copyLabel;
        copyBtn.setAttribute('aria-label', copyLabel);
        copyBtn.disabled = format === 'raw' && !hasRaw;
        if (remoteToggle) remoteToggle.hidden = format !== 'html';
        if (privacyBanner) privacyBanner.hidden = !blockRemote || format !== 'html';
        if (format === 'html') layoutPreview();
      });
    });

    const downstreamList = $('[data-downstream-list]', deliveryPane);
    const downstreamCount = $('[data-downstream-count]', container);
    const drawerDot = $('[data-drawer-dot]', container);
    const downstreamUpdated = $('[data-downstream-updated]', deliveryPane);
    const replySection = $('[data-reply-section]', deliveryPane);
    const replyList = $('[data-reply-list]', deliveryPane);
    const replyCount = $('[data-reply-count]', deliveryPane);
    let replies = Array.isArray(email.replies) ? [...email.replies] : [];

    function renderReplies() {
      replySection.hidden = replies.length === 0;
      if (!replies.length) {
        replyList.innerHTML = '';
        return;
      }
      replyCount.textContent = `${replies.length} 条`;
      replyList.innerHTML = replies.map((item) => {
        const failed = item.status === 'failed';
        const statusLabel = failed ? '失败' : '已发送';
        const snippet = String(item.text_body || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        return `
          <article class="delivery-card node-${failed ? 'failed' : 'success'}" data-sent-id="${item.id}">
            <div class="delivery-card-head">
              <span class="delivery-channel-icon channel-reply">${ICONS.reply}</span>
              <div class="delivery-card-info">
                <span class="delivery-card-channel">从 ${escapeHtml(item.from_addr)}</span>
                <strong class="downstream-target mono" title="${escapeHtml(item.to_addr)}">${escapeHtml(item.to_addr)}</strong>
              </div>
              <span class="downstream-status status-${failed ? 'failed' : 'success'}"><i></i>${statusLabel}</span>
            </div>
            ${snippet ? `<div class="reply-card-snippet">${escapeHtml(snippet)}</div>` : ''}
            ${item.error ? `<div class="downstream-error">${escapeHtml(item.error)}</div>` : ''}
            <div class="delivery-card-foot">
              <span class="delivery-card-meta"><time title="${escapeHtml(fullTime(item.created_at))}">${escapeHtml(relTime(item.created_at))}</time></span>
            </div>
          </article>`;
      }).join('');
    }
    renderReplies();
    let downstreamSeq = 0;
    let downstreamLoading = false;
    let downstreamState: DownstreamListResponse = { tracked: false, data: [] };
    let confirmingDownstreamId: string | null = null;
    let downstreamFingerprint = '';
    let active = true;

    function renderDownstreams(result: DownstreamListResponse) {
      downstreamState = result;
      downstreamFingerprint = JSON.stringify(result);
      downstreamCount.textContent = String(result.data.length);
      downstreamCount.hidden = result.data.length === 0;

      if (result.data.length > 0) {
        const hasFailure = result.data.some((item) => item.status === 'failed' || (item.status === 'pending' && item.is_stale));
        const hasPending = result.data.some((item) => item.status === 'pending' && !item.is_stale);
        drawerDot.hidden = false;
        drawerDot.className = `drawer-status-dot is-${hasFailure ? 'failed' : hasPending ? 'pending' : 'success'}`;
      } else {
        drawerDot.hidden = true;
      }

      const legacyHint = result.tracked ? '' : `
        <div class="downstream-legacy">这封邮件没有完整的自动下游记录：可能接收于功能上线前，或记录阶段发生过异常。</div>`;

      if (!result.data.length) {
        downstreamList.innerHTML = `${legacyHint}
          <div class="downstream-empty">
            ${result.tracked ? '未命中任何启用的自动投递规则' : '暂无投递记录'}
          </div>`;
        return;
      }

      downstreamList.innerHTML = legacyHint + result.data.map((item) => {
        const stale = item.status === 'pending' && item.is_stale;
        const visibleStatus = stale ? 'stale' : item.status;
        const statusLabel = {
          pending: '执行中',
          success: '成功',
          failed: '失败',
          stale: '执行中断',
        }[visibleStatus];
        const channelLabel = item.channel === 'telegram' ? 'Telegram' : item.channel === 'bark' ? 'Bark' : '邮件转发';
        const sourceLabel = item.source === 'quick_forward'
          ? (item.channel === 'forward' ? '手动转发' : '手动推送')
          : '自动规则';
        const botLabel = item.channel === 'telegram' && item.telegram_bot_name
          ? ` · ${item.telegram_bot_name}`
          : '';
        const isConfirming = confirmingDownstreamId === String(item.id);
        const retryAction = isConfirming ? `
          <div class="downstream-confirm" role="group" aria-label="确认再次触发">
            <span>确定再次触发？</span>
            <button type="button" class="btn btn-sm" data-cancel-retry="${item.id}">取消</button>
            <button type="button" class="btn btn-primary btn-sm" data-confirm-retry="${item.id}">确认</button>
          </div>` : `
          <button type="button" class="btn btn-sm" data-retry-downstream="${item.id}"
            ${item.status === 'pending' && !stale ? 'disabled' : ''}>${ICONS.forward} 再次触发</button>`;

        const channelIcon = item.channel === 'bark' ? 'B' : item.channel === 'telegram' ? ICONS.send : ICONS.mail;
        return `
          <article class="delivery-card node-${visibleStatus}" data-downstream-id="${item.id}">
            <div class="delivery-card-head">
              <span class="delivery-channel-icon channel-${item.channel}">${channelIcon}</span>
              <div class="delivery-card-info">
                <span class="delivery-card-channel">${escapeHtml(channelLabel)}${escapeHtml(botLabel)} · ${escapeHtml(sourceLabel)}</span>
                <strong class="downstream-target mono" title="${escapeHtml(item.target)}">${escapeHtml(item.target)}</strong>
              </div>
              <span class="downstream-status status-${visibleStatus}"><i></i>${escapeHtml(statusLabel)}</span>
            </div>
            ${item.last_error ? `<div class="downstream-error">${escapeHtml(item.last_error)}</div>` : ''}
            <div class="delivery-card-foot">
              <span class="delivery-card-meta">第 ${item.attempt_count} 次 · <time title="${escapeHtml(fullTime(item.last_triggered_at))}">${escapeHtml(relTime(item.last_triggered_at))}</time></span>
              <div class="delivery-card-action">${retryAction}</div>
            </div>
          </article>`;
      }).join('');
    }

    let downstreamTimer: number | null = null;

    function stopDownstreamPolling() {
      if (downstreamTimer !== null) {
        clearInterval(downstreamTimer);
        downstreamTimer = null;
      }
    }

    function ensureDownstreamPolling() {
      if (!active || downstreamTimer !== null) return;
      downstreamTimer = setInterval(() => {
        if (!active || document.hidden || $('#tab-emails')?.hidden) return;
        void loadDownstreams({ quiet: true });
      }, 5000);
    }

    async function loadDownstreams({ quiet = false }: { quiet?: boolean } = {}) {
      if (!active || downstreamLoading) return;
      downstreamLoading = true;
      const my = ++downstreamSeq;
      if (!quiet && !downstreamState.data.length) {
        downstreamList.innerHTML = '<div class="downstream-loading"><span class="spinner" aria-hidden="true"></span>正在读取投递记录…</div>';
      }
      try {
        const result = await api<DownstreamListResponse>(`/emails/${email.id}/downstreams`);
        if (!active || my !== downstreamSeq) return;
        const nextFingerprint = JSON.stringify(result);
        if (nextFingerprint !== downstreamFingerprint) renderDownstreams(result);
        // 24-hour clock in every locale, matching the fixed-format times elsewhere in the console.
        downstreamUpdated.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
        const hasPending = !result.tracked || result.data.some((item) => item.status === 'pending' && !item.is_stale);
        if (hasPending) ensureDownstreamPolling();
        else stopDownstreamPolling();
      } catch (error) {
        if (!active || my !== downstreamSeq || isUnauthorized(error)) return;
        if (!quiet || !downstreamState.data.length) {
          downstreamList.innerHTML = `<div class="downstream-load-error">状态加载失败：${escapeHtml(errorMessage(error))}</div>`;
        }
      } finally {
        downstreamLoading = false;
      }
    }

    downstreamList.addEventListener('click', async (event) => {
      const retryButton = (event.target as Element).closest<HTMLElement>('[data-retry-downstream]');
      if (retryButton) {
        confirmingDownstreamId = retryButton.dataset.retryDownstream ?? null;
        renderDownstreams(downstreamState);
        return;
      }

      const cancelButton = (event.target as Element).closest('[data-cancel-retry]');
      if (cancelButton) {
        confirmingDownstreamId = null;
        renderDownstreams(downstreamState);
        return;
      }

      const confirmButton = (event.target as Element).closest<HTMLButtonElement>('[data-confirm-retry]');
      if (!confirmButton || confirmButton.disabled) return;
      const id = confirmButton.dataset.confirmRetry;
      const target = downstreamState.data.find((item) => String(item.id) === id);
      if (!target) return;

      confirmButton.disabled = true;
      confirmButton.innerHTML = '<span class="spinner" aria-hidden="true"></span>触发中…';
      try {
        await api(`/emails/${email.id}/downstreams/${id}/retry`, { method: 'POST' });
        confirmingDownstreamId = null;
        const retriedLabel = target.channel === 'telegram' ? 'Telegram 推送' : target.channel === 'bark' ? 'Bark 推送' : '邮件转发';
        toast(`${retriedLabel}已再次触发`, 'success');
      } catch (error) {
        confirmingDownstreamId = null;
        if (!isUnauthorized(error)) {
          const description = errorDetails(error)?.downstream?.description || errorMessage(error);
          toast(`再次触发失败：${description}`, 'error');
        }
      } finally {
        ensureDownstreamPolling();
        await loadDownstreams({ quiet: true });
      }
    });

    void loadDownstreams();

    const forwardForm = $<HTMLFormElement>('[data-forward-form]', deliveryPane);
    const forwardTrigger = $('[data-act="forward"]', deliveryPane);
    const forwardInput = $<HTMLInputElement>('input[name="to"]', forwardForm);
    const forwardError = $('[data-forward-error]', deliveryPane);
    const telegramForm = $<HTMLFormElement>('[data-telegram-form]', deliveryPane);
    const telegramTrigger = $('[data-act="telegram"]', deliveryPane);
    const telegramSelect = $<HTMLSelectElement>('select[name="bot_id"]', telegramForm);
    const telegramChatInput = $<HTMLInputElement>('input[name="chat_id"]', telegramForm);
    const telegramError = $('[data-telegram-error]', telegramForm);
    const barkForm = $<HTMLFormElement>('[data-bark-form]', deliveryPane);
    const barkTrigger = $('[data-act="bark"]', deliveryPane);
    const barkSelect = $<HTMLSelectElement>('select[name="endpoint_id"]', barkForm);
    const barkError = $('[data-bark-error]', barkForm);

    function closeAllDispatches() {
      for (const [form, trigger, errorEl] of [
        [forwardForm, forwardTrigger, forwardError],
        [telegramForm, telegramTrigger, telegramError],
        [barkForm, barkTrigger, barkError],
      ]) {
        form.hidden = true;
        trigger.classList.remove('active');
        trigger.setAttribute('aria-expanded', 'false');
        errorEl.hidden = true;
      }
    }

    async function refreshQuickTelegramBots() {
      const previous = telegramSelect.value;
      try {
        await loadTelegramBotCatalog();
        telegramSelect.innerHTML = telegramBotOptions(previous);
        telegramSelect.disabled = telegramBots.length === 0;
        if (!telegramBots.length) {
          telegramError.innerHTML = '<strong>尚未配置 Telegram Bot</strong><span>请先到“推送目标”添加并验证 Bot。</span>';
          telegramError.hidden = false;
        }
      } catch (error) {
        telegramSelect.disabled = true;
        telegramError.innerHTML = `<strong>Bot 列表加载失败</strong><span>${escapeHtml(errorMessage(error))}</span>`;
        telegramError.hidden = false;
      }
    }

    const openReply = () => {
      closeAllDispatches();
      openComposeModal({
        initialPrefix: email.to_prefix || '',
        initialTo: email.reply_to_addr || email.from_addr || '',
        initialSubject: replySubject(email.subject),
        initialText: buildReplyQuote(email, readablePlainText),
        replyToEmail: email,
        onSent: (sent) => {
          if (!sent || !active) return;
          replies = [sent, ...replies];
          renderReplies();
        },
      });
    };
    for (const root of [container, deliveryPane]) {
      root.querySelectorAll('[data-act="reply"]').forEach((btn) => {
        btn.addEventListener('click', openReply);
      });
    }

    forwardTrigger.addEventListener('click', () => {
      const alreadyOpen = !forwardForm.hidden;
      closeAllDispatches();
      if (alreadyOpen) return;
      forwardForm.hidden = false;
      forwardTrigger.classList.add('active');
      forwardTrigger.setAttribute('aria-expanded', 'true');
      forwardInput.focus();
    });
    $('[data-act="cancel-forward"]', deliveryPane).addEventListener('click', closeAllDispatches);
    forwardForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const to = forwardInput.value.trim();
      if (!forwardInput.checkValidity()) {
        forwardInput.reportValidity();
        return;
      }

      const sendButton = $<HTMLButtonElement>('button[type="submit"]', forwardForm);
      const spinner = $('.spinner', sendButton);
      const label = $('[data-forward-label]', sendButton);
      sendButton.disabled = true;
      spinner.classList.remove('hidden');
      label.textContent = '发送中…';
      forwardError.hidden = true;

      try {
        await api(`/emails/${email.id}/forward`, {
          method: 'POST',
          body: JSON.stringify({ to }),
        });
        forwardForm.reset();
        closeAllDispatches();
        toast(`邮件已转发到 ${to}`, 'success');
      } catch (error) {
        if (!isUnauthorized(error)) {
          const details = errorDetails(error)?.email;
          const codeLine = details?.code ? `<code>${escapeHtml(details.code)}</code>` : '';
          const description = details?.description || errorMessage(error);
          forwardError.innerHTML = `
            <strong>${escapeHtml(errorMessage(error))}</strong>
            ${codeLine}
            <span>${escapeHtml(description)}</span>
            <small>请确认「设置 → 邮件发送」已完成配置且发件域名已验证。</small>`;
          forwardError.hidden = false;
        }
      } finally {
        sendButton.disabled = false;
        spinner.classList.add('hidden');
        label.textContent = '发送';
        ensureDownstreamPolling();
        void loadDownstreams({ quiet: true });
      }
    });

    telegramTrigger.addEventListener('click', async () => {
      const alreadyOpen = !telegramForm.hidden;
      closeAllDispatches();
      if (alreadyOpen) return;
      telegramForm.hidden = false;
      telegramTrigger.classList.add('active');
      telegramTrigger.setAttribute('aria-expanded', 'true');
      await refreshQuickTelegramBots();
      if (!telegramForm.hidden && !telegramSelect.disabled) {
        telegramSelect.focus();
      }
    });
    $('[data-act="cancel-telegram"]', deliveryPane).addEventListener('click', closeAllDispatches);
    telegramForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const botId = telegramSelect.value;
      const chatId = telegramChatInput.value.trim();
      if (!botId) {
        telegramError.innerHTML = '<strong>请选择 Telegram Bot</strong><span>如果列表为空，请先到“推送目标”添加 Bot。</span>';
        telegramError.hidden = false;
        return;
      }
      if (!/^-?\d+$/.test(chatId)) {
        telegramError.innerHTML = '<strong>Chat ID 格式不正确</strong><span>个人会话为正数，群组或频道通常为负数。</span>';
        telegramError.hidden = false;
        telegramChatInput.focus();
        return;
      }

      const sendButton = $<HTMLButtonElement>('button[type="submit"]', telegramForm);
      const spinner = $('.spinner', sendButton);
      const label = $('[data-telegram-label]', sendButton);
      const selectedBot = telegramBots.find((bot) => String(bot.id) === botId);
      sendButton.disabled = true;
      spinner.classList.remove('hidden');
      label.textContent = '推送中…';
      telegramError.hidden = true;

      try {
        await api(`/emails/${email.id}/telegram`, {
          method: 'POST',
          body: JSON.stringify({ bot_id: botId, chat_id: chatId }),
        });
        telegramForm.reset();
        closeAllDispatches();
        toast(`已通过 ${selectedBot?.name || 'Telegram Bot'} 推送到 ${chatId}`, 'success');
      } catch (error) {
        if (!isUnauthorized(error)) {
          const details = errorDetails(error)?.downstream;
          const codeLine = details?.code ? `<code>${escapeHtml(details.code)}</code>` : '';
          const description = details?.description || errorMessage(error);
          telegramError.innerHTML = `
            <strong>${escapeHtml(errorMessage(error))}</strong>
            ${codeLine}
            <span>${escapeHtml(description)}</span>
            <small>请确认 Bot Token、Chat ID、会话状态以及机器人发送权限。</small>`;
          telegramError.hidden = false;
        }
      } finally {
        sendButton.disabled = false;
        spinner.classList.add('hidden');
        label.textContent = '推送';
        ensureDownstreamPolling();
        void loadDownstreams({ quiet: true });
      }
    });

    barkTrigger.addEventListener('click', async () => {
      const alreadyOpen = !barkForm.hidden;
      closeAllDispatches();
      if (alreadyOpen) return;
      barkForm.hidden = false;
      barkTrigger.classList.add('active');
      barkTrigger.setAttribute('aria-expanded', 'true');
      try {
        await loadDestinationCatalogs();
        barkSelect.innerHTML = barkEndpointOptions(barkSelect.value);
        barkSelect.disabled = !barkEndpoints.length;
        if (!barkEndpoints.length) {
          barkError.innerHTML = '<strong>尚未配置 Bark 目标</strong><span>请先到“推送目标”添加设备。</span>';
          barkError.hidden = false;
        } else barkSelect.focus();
      } catch (error) {
        barkError.innerHTML = `<strong>目标列表加载失败</strong><span>${escapeHtml(errorMessage(error))}</span>`;
        barkError.hidden = false;
      }
    });
    $('[data-act="cancel-bark"]', deliveryPane).addEventListener('click', closeAllDispatches);
    barkForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const endpointId = barkSelect.value;
      if (!endpointId) {
        barkError.innerHTML = '<strong>请选择 Bark 目标</strong><span>如果列表为空，请先到“推送目标”添加设备。</span>';
        barkError.hidden = false;
        return;
      }
      const button = $<HTMLButtonElement>('button[type="submit"]', barkForm);
      const spinner = $('.spinner', button);
      const label = $('[data-bark-label]', button);
      const endpoint = barkEndpoints.find((item) => String(item.id) === endpointId);
      button.disabled = true;
      spinner.classList.remove('hidden');
      label.textContent = '推送中…';
      try {
        await api(`/emails/${email.id}/bark`, {
          method: 'POST',
          body: JSON.stringify({ endpoint_id: endpointId }),
        });
        barkForm.reset();
        closeAllDispatches();
        toast(`已推送到 ${endpoint?.name || 'Bark'}`, 'success');
      } catch (error) {
        if (!isUnauthorized(error)) {
          const description = errorDetails(error)?.downstream?.description || errorMessage(error);
          barkError.innerHTML = `<strong>${escapeHtml(errorMessage(error))}</strong><span>${escapeHtml(description)}</span>`;
          barkError.hidden = false;
        }
      } finally {
        button.disabled = false;
        spinner.classList.add('hidden');
        label.textContent = '推送';
        ensureDownstreamPolling();
        void loadDownstreams({ quiet: true });
      }
    });

    cleanupReader = () => {
      active = false;
      stopDownstreamPolling();
      window.removeEventListener('resize', layoutPreview);
    };
  }

  function openDetail(summary: EmailSummary) {
    const my = ++detailSeq;
    disposeReader();
    if (selectedId === null) listScrollY = window.scrollY || 0;
    selectedId = String(summary.id);
    shellEl()?.classList.add('has-selection');
    syncSelectedRowHighlight();
    if (phoneLayout.matches) {
      window.scrollTo?.({ top: 0, behavior: 'instant' });
    }

    const container = readerEl();
    container.innerHTML = `
      <div class="reader-bar">
        <div class="reader-bar-top">
          <button type="button" class="btn btn-sm btn-ghost reader-back-btn" data-act="back-list">
            ${ICONS.chevronLeft}<span>收件箱</span>
          </button>
        </div>
      </div>
      <div class="detail-loading" role="status">
        <span class="spinner" aria-hidden="true"></span>
        <span>正在加载邮件正文…</span>
      </div>`;
    container.querySelector('[data-act="back-list"]')?.addEventListener('click', backToList);

    async function loadDetail() {
      try {
        const email = await api<EmailDetail>(`/emails/${summary.id}`);
        if (my !== detailSeq) return;
        if (!summary.is_read) email.is_read = true;
        renderDetail(email);
        if (!summary.is_read) {
          try {
            const result = await api<UnreadCountResponse>(`/emails/${summary.id}/read`, {
              method: 'PATCH',
              body: JSON.stringify({ is_read: true }),
            });
            summary.is_read = true;
            const row = listEl().querySelector(`.mail-row[data-id="${summary.id}"]`);
            if (row) {
              row.classList.remove('is-unread');
              row.setAttribute('aria-label', summary.subject || '无主题');
              const state = row.querySelector('.sr-only');
              if (state) state.textContent = '已读';
            }
            renderUnreadCount(result.unread_count);
          } catch (error) {
            if (!isUnauthorized(error)) {
              console.error('Failed to mark email as read', error);
            }
          }
        }
      } catch (err) {
        if (my !== detailSeq || isUnauthorized(err)) return;
        container.innerHTML = `
          <div class="reader-bar">
            <div class="reader-bar-top">
              <button type="button" class="btn btn-sm btn-ghost reader-back-btn" data-act="back-list">
                ${ICONS.chevronLeft}<span>收件箱</span>
              </button>
            </div>
          </div>
          <div class="detail-error">${errorStateHtml(errorMessage(err))}</div>`;
        container.querySelector('[data-act="back-list"]')?.addEventListener('click', backToList);
        container.querySelector('[data-retry]')?.addEventListener('click', () => openDetail(summary));
      }
    }

    void loadDetail();
  }

  // A list row or the open message: only its id and sender are read.
  async function remove(email: Pick<EmailSummary, 'id' | 'from_addr'>) {
    const ok = await confirmDialog({
      title: '删除邮件',
      message: `确定删除来自 ${email.from_addr} 的邮件？此操作不可撤销。`,
    });
    if (!ok) return;
    try {
      await api(`/emails/${email.id}`, { method: 'DELETE' });
      selectedBatchIds.delete(String(email.id));
      toast('邮件已删除', 'success');
      if (String(email.id) === selectedId) backToList();
      void load();
    } catch (err) {
      if (!isUnauthorized(err)) toast(`删除失败：${errorMessage(err)}`, 'error');
    }
  }

  function openComposeModal({
    initialPrefix = '',
    initialTo = '',
    initialSubject = '',
    initialText = '',
    replyToEmail = null,
    onSent = null,
  }: ComposeOptions = {}) {
    const isReply = Boolean(replyToEmail);
    const fixedReceiveDomain = replyToEmail ? emailDomain(replyToEmail.to_addr) : '';
    const overlay = openModal(`
      <form class="compose-email-form" novalidate>
        <div class="modal-header">
          <div class="modal-heading">
            <h3 class="modal-title">${isReply ? '回复邮件' : '写邮件'}</h3>
            <p class="modal-subtitle">${replyToEmail
              ? `回复来自 ${escapeHtml(replyToEmail.reply_to_addr || replyToEmail.from_addr)} 的邮件`
              : '使用已验证发信域名下的任意前缀向外发送纯文本邮件'}</p>
          </div>
          <button type="button" class="icon-btn" data-act="close" title="关闭" aria-label="关闭">${ICONS.close}</button>
        </div>
        <div class="modal-body compose-modal-body">
          <div class="compose-warning" data-compose-warning hidden>
            <span data-compose-warning-text></span>
            <button type="button" class="btn btn-sm" data-act="goto-settings">前往设置</button>
          </div>
          <div class="field compose-prefix-field">
            <label class="field-label" for="compose-prefix">发件前缀</label>
            <div class="compose-prefix-anchor">
              <div class="compose-prefix-control">
                <input id="compose-prefix" name="prefix" type="text" maxlength="64"
                  value="${escapeHtml(initialPrefix)}" placeholder="输入或选择前缀，如 hi、github"
                  autocomplete="off" spellcheck="false" role="combobox"
                  aria-expanded="false" aria-autocomplete="list" aria-controls="compose-prefix-menu" required>
                <span class="compose-prefix-domain mono" data-compose-domain hidden></span>
                <button type="button" class="icon-btn compose-prefix-toggle" data-compose-prefix-toggle
                  title="选择常用前缀" aria-label="展开常用前缀" hidden>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
                </button>
              </div>
              <div id="compose-prefix-menu" class="compose-prefix-menu" role="listbox" data-compose-menu hidden></div>
            </div>
            <small class="field-help compose-address-preview" data-compose-preview>正在读取发信配置…</small>
          </div>
          <div class="field">
            <label class="field-label" for="compose-to">收件人</label>
            <input id="compose-to" name="to" type="email" maxlength="254"
              value="${escapeHtml(initialTo)}" placeholder="recipient@example.com"
              autocomplete="email" required>
          </div>
          <div class="field">
            <label class="field-label" for="compose-subject">主题</label>
            <input id="compose-subject" name="subject" type="text" maxlength="998"
              value="${escapeHtml(initialSubject)}" placeholder="邮件主题" autocomplete="off" required>
          </div>
          <div class="field">
            <label class="field-label" for="compose-text">正文</label>
            <textarea id="compose-text" name="text" class="compose-textarea" rows="8"
              placeholder="输入邮件正文（纯文本）" required></textarea>
          </div>
          <div class="downstream-create-error" data-compose-error role="alert" hidden></div>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn" data-act="close">取消</button>
          <button type="submit" class="btn btn-primary" data-compose-submit>
            <span class="spinner hidden" aria-hidden="true"></span>
            <span data-compose-label>发送</span>
          </button>
        </div>
      </form>
    `);

    const form = $<HTMLFormElement>('.compose-email-form', overlay);
    const prefixInput = $<HTMLInputElement>('#compose-prefix', form);
    const prefixDomainEl = $('[data-compose-domain]', form);
    const prefixToggleBtn = $<HTMLButtonElement>('[data-compose-prefix-toggle]', form);
    const prefixMenuEl = $('[data-compose-menu]', form);
    const toInput = $<HTMLInputElement>('#compose-to', form);
    const subjectInput = $<HTMLInputElement>('#compose-subject', form);
    const textInput = $<HTMLTextAreaElement>('#compose-text', form);
    const previewEl = $('[data-compose-preview]', form);
    const warningEl = $('[data-compose-warning]', form);
    const warningTextEl = $('[data-compose-warning-text]', form);
    const errorEl = $('[data-compose-error]', form);
    const submitBtn = $<HTMLButtonElement>('[data-compose-submit]', form);
    const spinnerEl = $('.spinner', submitBtn);
    const labelEl = $('[data-compose-label]', submitBtn);

    textInput.value = initialText;

    let closed = false;
    let menuOpen = false;
    let activeIndex = -1;
    let filteredPrefixes: string[] = [];
    let context: ComposeContext = {
      loaded: false,
      configured: true,
      send_domain: '',
      receive_domain: fixedReceiveDomain,
      prefixes: [],
    };

    overlay.addEventListener('modal-closed', () => { closed = true; });
    overlay.querySelectorAll('[data-act="close"]').forEach((btn) => {
      btn.addEventListener('click', closeModal);
    });
    $('[data-act="goto-settings"]', overlay).addEventListener('click', () => {
      closeModal();
      switchTab('settings');
    });

    function resolvedSendDomain() {
      const receiveDomain = fixedReceiveDomain || context.receive_domain || '';
      return context.send_domain || receiveDomain;
    }

    function updatePreview() {
      const normalized = prefixInput.value.trim().toLowerCase();
      const receiveDomain = fixedReceiveDomain || context.receive_domain || '';
      const sendDomain = resolvedSendDomain();
      prefixDomainEl.textContent = sendDomain ? `@${sendDomain}` : '';
      prefixDomainEl.hidden = !sendDomain;

      if (!context.loaded) {
        previewEl.textContent = '正在读取发信配置…';
        return;
      }
      if (!sendDomain) {
        previewEl.textContent = '尚未确定发件域名，请先在「设置 → 邮件发送」中配置发件地址。';
        return;
      }
      if (!normalized) {
        if (receiveDomain && receiveDomain !== sendDomain) {
          previewEl.innerHTML = `可自由输入任意前缀；跨域发信时将自动附带 <code>Reply-To: 前缀@${escapeHtml(receiveDomain)}</code>`;
        } else {
          previewEl.textContent = '可自由输入任意新前缀，或点右侧箭头选择常用前缀。';
        }
        return;
      }
      const fromAddr = `${normalized}@${sendDomain}`;
      const fromDisplay = `${normalized} <${fromAddr}>`;
      if (receiveDomain && receiveDomain !== sendDomain) {
        previewEl.innerHTML = `发件人 <code>${escapeHtml(fromDisplay)}</code> · 对方回复将进入 <code>${escapeHtml(`${normalized}@${receiveDomain}`)}</code>`;
      } else {
        previewEl.innerHTML = `发件人 <code>${escapeHtml(fromDisplay)}</code>`;
      }
    }

    function closePrefixMenu() {
      if (!menuOpen) return;
      menuOpen = false;
      activeIndex = -1;
      prefixMenuEl.hidden = true;
      prefixInput.setAttribute('aria-expanded', 'false');
      prefixToggleBtn.classList.remove('is-open');
    }

    function renderPrefixMenu({ showAll = false }: { showAll?: boolean } = {}) {
      if (!context.prefixes.length) {
        closePrefixMenu();
        return;
      }
      const query = showAll ? '' : prefixInput.value.trim().toLowerCase();
      const starts: string[] = [];
      const contains: string[] = [];
      for (const item of context.prefixes) {
        if (!query || item.startsWith(query)) starts.push(item);
        else if (item.includes(query)) contains.push(item);
      }
      filteredPrefixes = [...starts, ...contains];
      if (!filteredPrefixes.length) {
        closePrefixMenu();
        return;
      }
      if (activeIndex >= filteredPrefixes.length) activeIndex = 0;
      const domain = resolvedSendDomain();
      const current = prefixInput.value.trim().toLowerCase();
      prefixMenuEl.innerHTML = filteredPrefixes.map((item, idx) => `
        <button type="button" class="compose-prefix-option${idx === activeIndex ? ' is-active' : ''}${item === current ? ' is-selected' : ''}"
          role="option" aria-selected="${item === current}" data-prefix-option="${escapeHtml(item)}" data-prefix-index="${idx}">
          <span class="compose-prefix-opt-name mono">${escapeHtml(item)}</span>
          ${domain ? `<span class="compose-prefix-opt-domain mono">@${escapeHtml(domain)}</span>` : ''}
        </button>
      `).join('');
      menuOpen = true;
      prefixMenuEl.hidden = false;
      prefixInput.setAttribute('aria-expanded', 'true');
      prefixToggleBtn.classList.add('is-open');
    }

    function selectPrefixOption(value: string) {
      prefixInput.value = value;
      updatePreview();
      closePrefixMenu();
      prefixInput.focus();
    }

    prefixInput.addEventListener('input', () => {
      activeIndex = -1;
      updatePreview();
      if (context.prefixes.length) renderPrefixMenu();
    });
    prefixInput.addEventListener('focus', () => {
      if (context.prefixes.length && !prefixInput.value.trim()) {
        renderPrefixMenu({ showAll: true });
      }
    });
    prefixInput.addEventListener('keydown', (event) => {
      if (!menuOpen) {
        if (event.key === 'ArrowDown' && context.prefixes.length) {
          event.preventDefault();
          activeIndex = 0;
          renderPrefixMenu();
        }
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        activeIndex = (activeIndex + 1) % filteredPrefixes.length;
        renderPrefixMenu();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        activeIndex = activeIndex <= 0 ? filteredPrefixes.length - 1 : activeIndex - 1;
        renderPrefixMenu();
      } else if (event.key === 'Enter' && activeIndex >= 0 && filteredPrefixes[activeIndex]) {
        event.preventDefault();
        selectPrefixOption(filteredPrefixes[activeIndex]);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePrefixMenu();
      }
    });
    prefixToggleBtn.addEventListener('mousedown', (event) => {
      event.preventDefault();
      if (menuOpen) closePrefixMenu();
      else {
        prefixInput.focus();
        renderPrefixMenu({ showAll: true });
      }
    });
    prefixMenuEl.addEventListener('mousedown', (event) => {
      const option = (event.target as Element).closest<HTMLElement>('[data-prefix-option]');
      if (!option) return;
      event.preventDefault();
      selectPrefixOption(option.dataset.prefixOption ?? '');
    });
    form.addEventListener('mousedown', (event) => {
      if (menuOpen && !(event.target as Element).closest('.compose-prefix-field')) {
        closePrefixMenu();
      }
    });
    prefixInput.addEventListener('blur', () => {
      setTimeout(() => {
        if (!closed && document.activeElement !== prefixInput) closePrefixMenu();
      }, 120);
    });

    void (async () => {
      try {
        const res = await api<OutboundContext>('/outbound/context');
        if (closed) return;
        context = {
          loaded: true,
          configured: Boolean(res.configured),
          send_domain: res.send_domain || '',
          receive_domain: fixedReceiveDomain || res.receive_domain || '',
          prefixes: Array.isArray(res.prefixes) ? res.prefixes : [],
        };
        prefixToggleBtn.hidden = context.prefixes.length === 0;
        if (!context.configured) {
          warningTextEl.textContent = '尚未配置邮件发送服务，请先完成设置后再发送。';
          warningEl.hidden = false;
          submitBtn.disabled = true;
        } else if (!context.send_domain) {
          warningTextEl.textContent = '尚未配置发件地址，无法确定发件域名。';
          warningEl.hidden = false;
          submitBtn.disabled = true;
        } else {
          warningEl.hidden = true;
        }
        updatePreview();
      } catch (err) {
        if (closed || isUnauthorized(err)) return;
        context.loaded = true;
        previewEl.textContent = `无法读取发信配置：${errorMessage(err)}`;
      }
    })();

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorEl.hidden = true;

      const sendPrefix = prefixInput.value.trim().toLowerCase();
      const to = toInput.value.trim();
      const subject = subjectInput.value.trim();
      const text = textInput.value;

      if (!sendPrefix) {
        prefixInput.focus();
        errorEl.innerHTML = '<strong>请填写发件前缀</strong>';
        errorEl.hidden = false;
        return;
      }
      if (!to || !toInput.checkValidity()) {
        toInput.reportValidity();
        return;
      }
      if (!subject) {
        subjectInput.focus();
        errorEl.innerHTML = '<strong>请填写邮件主题</strong>';
        errorEl.hidden = false;
        return;
      }
      if (!text.trim()) {
        textInput.focus();
        errorEl.innerHTML = '<strong>请填写邮件正文</strong>';
        errorEl.hidden = false;
        return;
      }

      submitBtn.disabled = true;
      spinnerEl.classList.remove('hidden');
      labelEl.textContent = '发送中…';

      try {
        const res = await api<SendEmailResponse>('/outbound/send', {
          method: 'POST',
          body: JSON.stringify({
            prefix: sendPrefix,
            to,
            subject,
            text,
            ...(replyToEmail ? { reply_to_email_id: replyToEmail.id } : {}),
          }),
        });
        closeModal();
        toast(`邮件已从 ${res.from} 发往 ${to}`, 'success');
        if (onSent) onSent(res.sent);
      } catch (error) {
        if (!isUnauthorized(error)) {
          const body = errorDetails(error);
          const details = body?.email;
          const codeLine = details?.code ? `<code>${escapeHtml(details.code)}</code>` : '';
          const description = details?.description || errorMessage(error);
          errorEl.innerHTML = `
            <strong>${escapeHtml(errorMessage(error))}</strong>
            ${codeLine}
            <span>${escapeHtml(description)}</span>`;
          errorEl.hidden = false;
          if (onSent && body?.sent) onSent(body.sent);
        }
      } finally {
        if (!closed) {
          submitBtn.disabled = false;
          spinnerEl.classList.add('hidden');
          labelEl.textContent = '发送';
        }
      }
    });

    if (isReply) {
      textInput.focus();
      textInput.setSelectionRange(0, 0);
    } else if (initialPrefix) {
      toInput.focus();
    } else {
      prefixInput.focus();
    }
  }

  function init() {
    $('#emails-compose')?.addEventListener('click', () => {
      const parsed = parseInboxSearch(searchQuery);
      openComposeModal({ initialPrefix: parsed.prefix });
    });

    const doSearch = (value: string) => {
      const next = value.trim();
      if (next === searchQuery) return;
      searchQuery = next;
      page = 1;
      void load();
    };
    const searchInput = $<HTMLInputElement>('#email-search');
    searchInput.addEventListener('input', debounce(() => doSearch(searchInput.value), 300));
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') doSearch(searchInput.value);
    });

    document.querySelectorAll<HTMLElement>('[data-inbox-filter]').forEach((button) => {
      button.addEventListener('click', () => {
        const nextUnread = button.dataset.inboxFilter === 'unread';
        if (nextUnread === unreadOnly) return;
        unreadOnly = nextUnread;
        page = 1;
        document.querySelectorAll<HTMLElement>('[data-inbox-filter]').forEach((tab) => {
          tab.setAttribute('aria-pressed', String((tab.dataset.inboxFilter === 'unread') === unreadOnly));
        });
        void load();
      });
    });

    $('#emails-mark-all-read')?.addEventListener('click', async () => {
      const btn = $<HTMLButtonElement>('#emails-mark-all-read');
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        const parsed = parseInboxSearch(searchQuery);
        const res = await api<{ updated: number; unread_count: number }>('/emails/mark-all-read', {
          method: 'POST',
          body: JSON.stringify(parsed.prefix ? { prefix: parsed.prefix } : {}),
        });
        renderUnreadCount(res.unread_count);
        for (const item of currentList) item.is_read = true;
        if (openEmailDetail) openEmailDetail.is_read = true;
        if (unreadOnly) {
          page = 1;
          await load({ quiet: true });
        } else {
          listEl().querySelectorAll('.mail-row.is-unread').forEach((row) => {
            row.classList.remove('is-unread');
            const sr = row.querySelector('.sr-only');
            if (sr) sr.textContent = '已读';
          });
        }
        toast(res.updated > 0 ? `已将 ${res.updated} 封邮件标为已读` : '所有邮件均已读', 'success');
      } catch (error) {
        if (!isUnauthorized(error)) toast(`操作失败：${errorMessage(error)}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    $('#emails-batch-toggle')?.addEventListener('click', () => {
      batchMode = !batchMode;
      if (!batchMode) selectedBatchIds.clear();
      syncBatchBar();
      if (currentList.length) {
        // Re-render current list rows with/without checkboxes without refetching
        render({
          data: currentList,
          total: Number($('#email-count').textContent?.replace(/\D+/g, '')) || currentList.length,
          unread_count: lastUnreadCount,
          page,
          limit: LIMIT,
        });
      }
    });

    $('#emails-select-all')?.addEventListener('change', (event) => {
      const checked = (event.target as HTMLInputElement).checked;
      for (const item of currentList) {
        if (checked) selectedBatchIds.add(String(item.id));
        else selectedBatchIds.delete(String(item.id));
      }
      listEl().querySelectorAll<HTMLInputElement>('[data-batch-check]').forEach((cb) => {
        cb.checked = checked;
      });
      syncBatchBar();
    });

    $('#emails-batch-cancel')?.addEventListener('click', () => {
      batchMode = false;
      selectedBatchIds.clear();
      syncBatchBar();
      if (currentList.length) {
        render({
          data: currentList,
          total: Number($('#email-count').textContent?.replace(/\D+/g, '')) || currentList.length,
          unread_count: lastUnreadCount,
          page,
          limit: LIMIT,
        });
      }
    });

    $('#emails-batch-delete')?.addEventListener('click', async () => {
      const ids = [...selectedBatchIds].map(Number).filter((n) => Number.isInteger(n) && n > 0);
      if (!ids.length) return;
      const confirmed = await confirmDialog({
        title: '批量删除邮件',
        message: `确定永久删除已选中的 ${ids.length} 封邮件吗？此操作不可撤销。`,
        confirmText: `删除 ${ids.length} 封`,
      });
      if (!confirmed) return;
      const btn = $<HTMLButtonElement>('#emails-batch-delete');
      btn.disabled = true;
      try {
        const res = await api<{ deleted: number; unread_count: number }>('/emails/batch-delete', {
          method: 'POST',
          body: JSON.stringify({ ids }),
        });
        if (selectedId !== null && selectedBatchIds.has(selectedId)) backToList();
        selectedBatchIds.clear();
        batchMode = false;
        renderUnreadCount(res.unread_count);
        syncBatchBar();
        toast(`已删除 ${res.deleted} 封邮件`, 'success');
        await load();
      } catch (error) {
        if (!isUnauthorized(error)) toast(`批量删除失败：${errorMessage(error)}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    $('#emails-refresh').addEventListener('click', async () => {
      const btn = $('#emails-refresh');
      btn.classList.add('spinning');
      await load({ quiet: true });
      btn.classList.remove('spinning');
    });

    $<HTMLButtonElement>('#page-prev').addEventListener('click', () => {
      if (page > 1) { page--; void load({ quiet: true }); }
    });
    $<HTMLButtonElement>('#page-next').addEventListener('click', () => {
      page++;
      void load({ quiet: true });
    });

    stateEl().addEventListener('click', (e) => {
      if ((e.target as Element).closest('[data-retry]')) void load();
    });

    listEl().addEventListener('click', (e) => {
      const target = e.target as Element;
      const batchCheck = target.closest<HTMLInputElement>('[data-batch-check]');
      if (batchCheck) {
        const id = batchCheck.dataset.batchCheck ?? '';
        if (batchCheck.checked) selectedBatchIds.add(id);
        else selectedBatchIds.delete(id);
        syncBatchBar();
        return;
      }
      const codeBtn = target.closest<HTMLElement>('[data-copy-code]');
      if (codeBtn) {
        copyText(codeBtn.dataset.copyCode ?? '', '验证码');
        return;
      }
      const delBtn = target.closest<HTMLElement>('[data-del]');
      if (delBtn) {
        const email = byId.get(delBtn.dataset.del ?? '');
        if (email) void remove(email);
        return;
      }
      const row = target.closest<HTMLElement>('.mail-row[data-id]');
      if (row) {
        const id = row.dataset.id ?? '';
        if (batchMode) {
          if (selectedBatchIds.has(id)) selectedBatchIds.delete(id);
          else selectedBatchIds.add(id);
          const cb = row.querySelector<HTMLInputElement>('[data-batch-check]');
          if (cb) cb.checked = selectedBatchIds.has(id);
          syncBatchBar();
          return;
        }
        const email = byId.get(id);
        if (email) openDetail(email);
      }
    });

    listEl().addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const row = (e.target as Element).closest<HTMLElement>('.mail-row[data-id]');
      if (row && e.target === row) {
        const id = row.dataset.id ?? '';
        const email = byId.get(id);
        if (email) openDetail(email);
      }
    });

    // Keyboard ↑/↓/j/k navigation and single-key actions inside the inbox tab
    document.addEventListener('keydown', (e) => {
      if ($('#tab-emails')?.hidden) return;
      if ($('#modal-root')?.children.length > 0) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const focused = e.target as HTMLElement | null;
      const tag = focused?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || focused?.isContentEditable) return;

      const activeRows = currentList;
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'j' || e.key === 'k') && activeRows.length) {
        e.preventDefault();
        const moveDown = e.key === 'ArrowDown' || e.key === 'j';
        const idx = activeRows.findIndex((item) => String(item.id) === selectedId);
        const nextIdx = moveDown
          ? (idx < 0 ? 0 : Math.min(activeRows.length - 1, idx + 1))
          : (idx <= 0 ? 0 : idx - 1);
        const target = activeRows[nextIdx];
        if (target && String(target.id) !== selectedId) {
          openDetail(target);
          listEl().querySelector(`.mail-row[data-id="${target.id}"]`)?.scrollIntoView({ block: 'nearest' });
        }
      } else if (openEmailDetail && String(openEmailDetail.id) === selectedId) {
        if (e.key === 'r') {
          e.preventDefault();
          readerEl()?.querySelector<HTMLElement>('.reader-bar-top [data-act="reply"]')?.click();
        } else if (e.key === 'u') {
          e.preventDefault();
          readerEl()?.querySelector<HTMLElement>('[data-act="toggle-read"]')?.click();
        } else if (e.key === '#' || e.key === 'Delete') {
          e.preventDefault();
          void remove(openEmailDetail);
        } else if (e.key === 'Escape') {
          const sheetClose = deliveryEl()?.querySelector<HTMLElement>('[data-act="close-drawer"]');
          if (sheetClose && !deliveryEl().hidden && !dockedDelivery.matches) {
            sheetClose.click();
            return;
          }
          backToList();
        }
      } else if (e.key === 'Escape' && selectedId !== null) {
        backToList();
      }
    });

    // Foreground quiet auto-refresh so newly received emails and OTPs appear without manual reload
    const quietRefresh = () => {
      if (document.hidden || $('#app')?.classList.contains('hidden') || !getToken()) return;
      if ($('#tab-emails')?.hidden) {
        void loadUnreadCount();
        return;
      }
      if (page === 1 && !batchMode) {
        const prevTopId = currentList[0]?.id ?? null;
        void load({ quiet: true }).then(() => {
          const nextTopId = currentList[0]?.id ?? null;
          if (prevTopId !== null && nextTopId !== null && nextTopId > prevTopId) {
            announce('收到新邮件');
          }
        });
      }
    };
    setInterval(quietRefresh, 30_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && Date.now() - lastPolledAt >= 15_000) {
        quietRefresh();
      }
    });
  }

  return { load, loadUnreadCount, init, openComposeModal };
})();

export { emailsView };
