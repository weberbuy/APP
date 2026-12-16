/**
 * Weber Workspace 跨 App 通用匿名回饋元件 (<weber-feedback>)
 *
 * 引入方式（任何 App 只需一行）：
 *   <script defer src="../shared/feedback-widget.js" data-app="LifeSchedule" data-position="bottom-left"></script>
 *
 * 特色：
 * - 純前端 Web Component + Shadow DOM 樣式隔離，零依賴、免 API_KEY，純 localStorage 使用者可用
 * - 自動附帶 App 名稱、window.APP_VERSION、頁面路徑與視窗尺寸
 * - 透過 Cloudflare Worker 代理寫入私有 Repo (weberbuy/Feedback)，不曝光任何私密 Token 或私人主機網域
 * - 使用匿名 ticketId 查詢結案狀態與開發者回覆（僅顯示 <!-- USER_REPLY --> 區塊）
 */
(function initWeberFeedbackWidget() {
  if (typeof window === 'undefined' || typeof customElements === 'undefined') return;
  if (customElements.get('weber-feedback')) return;

  // 部署完 Cloudflare Worker 後，將網址填入此處即可讓全部 App 立即生效
  const DEFAULT_ENDPOINT = 'https://weber-feedback.weberbuy.workers.dev';
  const STORAGE_TICKETS_KEY = 'weber_feedback_tickets_v1';
  const STORAGE_DRAFT_KEY = 'weber_feedback_draft_v1';
  const STORAGE_ENDPOINT_OVERRIDE_KEY = 'weber_feedback_endpoint';
  const POLL_COOLDOWN_MS = 5 * 60 * 1000; // 同票單每 5 分鐘最多自動查詢一次
  const MAX_STORED_TICKETS = 50;
  const TICKETS_PAGE_SIZE = 10;
  const STATUS_RANK = {
    new: 1,
    triaged: 2,
    'in-progress': 3,
    completed: 4,
    not_planned: 4,
  };
  const DEEP_LINK_ALLOWED_APPS = new Set([
    'LifeSchedule',
    'WordChecking',
    'MathChecking',
    'Vault',
    'EnglishReader',
    'Homepage',
    'XMWT06Bridge',
    'Other',
  ]);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeStorageGet(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? fallback : raw;
    } catch {
      return fallback;
    }
  }

  function safeStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  function normalizeTicket(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const ticketId = typeof raw.ticketId === 'string' ? raw.ticketId.trim() : '';
    if (!ticketId) return null;
    return {
      ticketId,
      app: typeof raw.app === 'string' && raw.app.trim() ? raw.app.trim() : 'Other',
      type: typeof raw.type === 'string' && raw.type.trim() ? raw.type.trim() : 'other',
      summary: typeof raw.summary === 'string' ? raw.summary : '',
      message: typeof raw.message === 'string' && raw.message.length > 0 ? raw.message : null,
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
      status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'new',
      reply: typeof raw.reply === 'string' && raw.reply.length > 0 ? raw.reply : null,
      repliedAt: typeof raw.repliedAt === 'string' && raw.repliedAt.length > 0 ? raw.repliedAt : null,
      lastCheckedAt: typeof raw.lastCheckedAt === 'number' && Number.isFinite(raw.lastCheckedAt) ? raw.lastCheckedAt : 0,
      unread: Boolean(raw.unread),
      readAt: typeof raw.readAt === 'number' && Number.isFinite(raw.readAt) ? raw.readAt : 0,
    };
  }

  function parseIsoMs(isoStr) {
    if (!isoStr) return 0;
    const ms = Date.parse(isoStr);
    return Number.isNaN(ms) ? 0 : ms;
  }

  function sortTicketsNewestFirst(list) {
    return list.toSorted((a, b) => {
      const diff = parseIsoMs(b.createdAt) - parseIsoMs(a.createdAt);
      if (diff !== 0) return diff;
      return b.ticketId.localeCompare(a.ticketId);
    });
  }

  function trimTickets(sortedList, max = MAX_STORED_TICKETS) {
    if (!Array.isArray(sortedList) || sortedList.length <= max) return sortedList;
    const kept = [];
    const rest = [];
    for (const t of sortedList) {
      const isPriority = Boolean(t.unread) || (t.status !== 'completed' && t.status !== 'not_planned');
      if (isPriority && kept.length < max) {
        kept.push(t);
      } else {
        rest.push(t);
      }
    }
    if (kept.length < max) {
      kept.push(...rest.slice(0, max - kept.length));
    }
    return sortTicketsNewestFirst(kept);
  }

  function mergeTicketPair(local, remote) {
    const localRank = STATUS_RANK[local.status] || 0;
    const remoteRank = STATUS_RANK[remote.status] || 0;

    let status = local.status;
    if (remoteRank > localRank) {
      status = remote.status;
    } else if (remoteRank === localRank && (remote.lastCheckedAt || 0) > (local.lastCheckedAt || 0)) {
      status = remote.status;
    }

    let reply = local.reply;
    let repliedAt = local.repliedAt;
    if (!local.reply && remote.reply) {
      reply = remote.reply;
      repliedAt = remote.repliedAt;
    } else if (local.reply && remote.reply) {
      const localReplyMs = parseIsoMs(local.repliedAt);
      const remoteReplyMs = parseIsoMs(remote.repliedAt);
      if (remoteReplyMs > localReplyMs || (remoteReplyMs === localReplyMs && (remote.lastCheckedAt || 0) > (local.lastCheckedAt || 0))) {
        reply = remote.reply;
        repliedAt = remote.repliedAt;
      }
    }

    const readAt = Math.max(local.readAt || 0, remote.readAt || 0);
    const sameContent =
      local.status === status &&
      local.reply === reply &&
      local.repliedAt === repliedAt;
    const remoteMatchesMerged =
      remote.status === status &&
      remote.reply === reply &&
      remote.repliedAt === repliedAt;

    let unread;
    if (sameContent && remoteMatchesMerged) {
      // 兩端狀態與回覆相同：只要任一端已讀即視為已讀
      unread = Boolean(local.unread && remote.unread);
    } else if (remoteMatchesMerged && !sameContent) {
      // 遠端帶來較新狀態或回覆：沿用遠端未讀狀態（若遠端已讀則不重複打擾）
      unread = Boolean(remote.unread);
    } else {
      // 本機較新
      unread = Boolean(local.unread);
    }

    return {
      ticketId: local.ticketId,
      app: local.app !== 'Other' ? local.app : remote.app,
      type: local.type !== 'other' ? local.type : remote.type,
      summary: local.summary || remote.summary,
      message: local.message || remote.message || null,
      createdAt: local.createdAt || remote.createdAt,
      status,
      reply,
      repliedAt,
      lastCheckedAt: Math.max(local.lastCheckedAt || 0, remote.lastCheckedAt || 0),
      unread,
      readAt,
    };
  }

  function isSemanticTicketEqual(a, b) {
    return (
      a.ticketId === b.ticketId &&
      a.app === b.app &&
      a.type === b.type &&
      a.summary === b.summary &&
      a.message === b.message &&
      a.createdAt === b.createdAt &&
      a.status === b.status &&
      a.reply === b.reply &&
      a.repliedAt === b.repliedAt &&
      a.unread === b.unread &&
      a.readAt === b.readAt
    );
  }

  function computeMergedTickets(localList, remoteList) {
    const map = new Map();
    const localMap = new Map();
    for (const raw of localList) {
      const t = normalizeTicket(raw);
      if (t) {
        map.set(t.ticketId, t);
        localMap.set(t.ticketId, t);
      }
    }
    let addedCount = 0;
    let updatedCount = 0;
    for (const raw of remoteList) {
      const r = normalizeTicket(raw);
      if (!r) continue;
      const existing = map.get(r.ticketId);
      if (!existing) {
        map.set(r.ticketId, r);
        addedCount++;
      } else {
        const merged = mergeTicketPair(existing, r);
        map.set(r.ticketId, merged);
        if (!isSemanticTicketEqual(existing, merged)) {
          updatedCount++;
        }
      }
    }
    const mergedList = trimTickets(sortTicketsNewestFirst(Array.from(map.values())), MAX_STORED_TICKETS);
    const changed = addedCount > 0 || updatedCount > 0 || mergedList.length !== localMap.size;
    return { mergedList, changed, addedCount, updatedCount };
  }

  function loadTickets() {
    try {
      const parsed = JSON.parse(safeStorageGet(STORAGE_TICKETS_KEY, '[]'));
      if (!Array.isArray(parsed)) return [];
      return parsed.map(normalizeTicket).filter(Boolean);
    } catch {
      return [];
    }
  }

  function saveTickets(list) {
    const normalized = trimTickets(
      sortTicketsNewestFirst(list.map(normalizeTicket).filter(Boolean)),
      MAX_STORED_TICKETS
    );
    safeStorageSet(STORAGE_TICKETS_KEY, JSON.stringify(normalized));
    return normalized;
  }

  function emitTicketsChanged(reason, tickets) {
    try {
      window.dispatchEvent(
        new CustomEvent('weber-feedback:changed', {
          detail: { reason, tickets },
          bubbles: true,
          composed: true,
        })
      );
    } catch {
      // ignore
    }
  }

  function formatLocalTime(isoStr) {
    if (!isoStr) return '';
    try {
      const d = new Date(isoStr);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleString('zh-TW', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  function statusMeta(status) {
    switch (status) {
      case 'completed':
        return { label: '已修改結案', cls: 'st-done' };
      case 'not_planned':
        return { label: '評估後不修改', cls: 'st-closed' };
      case 'in-progress':
        return { label: '處理中', cls: 'st-progress' };
      case 'triaged':
        return { label: '已檢視待排程', cls: 'st-triaged' };
      default:
        return { label: '已收到待檢視', cls: 'st-new' };
    }
  }

  // 在模組層級定義一次 <template>，每個實例深拷貝（避免重複 parse innerHTML）
  const template = document.createElement('template');
  template.innerHTML = `
    <style>
      :host {
        --fb-bg: #ffffff;
        --fb-surface: #f8fafc;
        --fb-border: #e2e8f0;
        --fb-text: #0f172a;
        --fb-muted: #64748b;
        --fb-primary: #4f46e5;
        --fb-primary-hover: #4338ca;
        --fb-danger: #dc2626;
        --fb-success: #059669;
        --fb-warn-bg: #fffbeb;
        --fb-warn-border: #fde68a;
        --fb-warn-text: #92400e;
        --fb-shadow: 0 12px 32px rgba(15, 23, 42, 0.18);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans TC", sans-serif;
        color-scheme: light dark;
      }

      :host([data-theme="dark"]) {
        --fb-bg: #1e293b;
        --fb-surface: #0f172a;
        --fb-border: #334155;
        --fb-text: #f1f5f9;
        --fb-muted: #94a3b8;
        --fb-primary: #6366f1;
        --fb-primary-hover: #4f46e5;
        --fb-warn-bg: #451a03;
        --fb-warn-border: #92400e;
        --fb-warn-text: #fde68a;
        --fb-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
      }

      @media (prefers-color-scheme: dark) {
        :host(:not([data-theme="light"])) {
          --fb-bg: #1e293b;
          --fb-surface: #0f172a;
          --fb-border: #334155;
          --fb-text: #f1f5f9;
          --fb-muted: #94a3b8;
          --fb-primary: #6366f1;
          --fb-primary-hover: #4f46e5;
          --fb-warn-bg: #451a03;
          --fb-warn-border: #92400e;
          --fb-warn-text: #fde68a;
          --fb-shadow: 0 16px 40px rgba(0, 0, 0, 0.45);
        }
      }

      * {
        box-sizing: border-box;
      }

      .fb-trigger {
        position: fixed;
        bottom: calc(1.25rem + env(safe-area-inset-bottom, 0px));
        left: 1.25rem;
        z-index: 45;
        display: inline-flex;
        align-items: center;
        gap: 0.45rem;
        min-height: 44px;
        min-width: 44px;
        padding: 0.55rem 0.9rem;
        border-radius: 9999px;
        border: 1px solid var(--fb-border);
        background: var(--fb-bg);
        color: var(--fb-text);
        font-size: 0.8125rem;
        font-weight: 700;
        cursor: pointer;
        box-shadow: 0 6px 20px rgba(15, 23, 42, 0.16);
        transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
        user-select: none;
        -webkit-tap-highlight-color: transparent;
      }

      :host([data-position="bottom-right"]) .fb-trigger {
        left: auto;
        right: 1.25rem;
      }

      .fb-trigger:hover {
        transform: translateY(-1px);
        border-color: var(--fb-primary);
        box-shadow: 0 8px 24px rgba(79, 70, 229, 0.22);
      }

      .fb-trigger:active {
        transform: scale(0.97);
      }

      .fb-trigger:focus-visible {
        outline: 2px solid var(--fb-primary);
        outline-offset: 2px;
      }

      .fb-badge {
        position: absolute;
        top: -4px;
        right: -4px;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 9999px;
        background: var(--fb-danger);
        color: #ffffff;
        font-size: 0.6875rem;
        font-weight: 800;
        display: none;
        align-items: center;
        justify-content: center;
        line-height: 1;
        box-shadow: 0 2px 6px rgba(220, 38, 38, 0.45);
      }

      .fb-badge[data-visible="true"] {
        display: inline-flex;
      }

      @media (max-width: 480px) {
        .fb-trigger {
          padding: 0.5rem 0.75rem;
          bottom: calc(1rem + env(safe-area-inset-bottom, 0px));
          left: 0.9rem;
        }
        :host([data-position="bottom-right"]) .fb-trigger {
          left: auto;
          right: 0.9rem;
        }
        .fb-trigger-text {
          display: none;
        }
      }

      /* 原生 <dialog> 樣式：只在 [open] 時設 display，並加上滾動鎖定防穿透 */
      dialog {
        margin: auto;
        padding: 0;
        border: 1px solid var(--fb-border);
        border-radius: 1rem;
        background: var(--fb-bg);
        color: var(--fb-text);
        width: min(520px, calc(100vw - 1.5rem));
        max-height: min(86dvh, 720px);
        box-shadow: var(--fb-shadow);
        overflow: hidden;
      }

      dialog[open] {
        display: flex;
        flex-direction: column;
      }

      dialog:modal {
        overscroll-behavior: contain;
      }

      dialog::backdrop {
        background: rgba(15, 23, 42, 0.55);
        backdrop-filter: blur(3px);
        overflow: hidden;
        overscroll-behavior: contain;
      }

      .fb-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        padding: 1rem 1.15rem 0.75rem;
        border-bottom: 1px solid var(--fb-border);
      }

      .fb-title-group h1 {
        margin: 0;
        font-size: 1.05rem;
        font-weight: 800;
        display: flex;
        align-items: center;
        gap: 0.4rem;
      }

      .fb-subtitle {
        margin: 0.2rem 0 0;
        font-size: 0.75rem;
        color: var(--fb-muted);
      }

      .fb-close-btn {
        min-width: 36px;
        min-height: 36px;
        border: none;
        border-radius: 0.6rem;
        background: transparent;
        color: var(--fb-muted);
        font-size: 1.15rem;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }

      .fb-close-btn:hover {
        background: var(--fb-surface);
        color: var(--fb-text);
      }

      .fb-tabs {
        display: flex;
        gap: 0.25rem;
        padding: 0.5rem 1.15rem 0;
        border-bottom: 1px solid var(--fb-border);
        background: var(--fb-surface);
      }

      .fb-tab {
        position: relative;
        flex: 1;
        min-height: 40px;
        border: none;
        background: transparent;
        color: var(--fb-muted);
        font-size: 0.8125rem;
        font-weight: 700;
        cursor: pointer;
        border-bottom: 2px solid transparent;
        padding: 0.45rem 0.5rem;
        transition: color 0.15s ease, border-color 0.15s ease;
      }

      .fb-tab[aria-selected="true"] {
        color: var(--fb-primary);
        border-bottom-color: var(--fb-primary);
      }

      .fb-body {
        padding: 1rem 1.15rem 1.15rem;
        overflow-y: auto;
        overscroll-behavior: contain;
        flex: 1;
      }

      .fb-panel[hidden] {
        display: none;
      }

      .fb-notice {
        font-size: 0.75rem;
        line-height: 1.45;
        padding: 0.6rem 0.75rem;
        border-radius: 0.65rem;
        background: var(--fb-warn-bg);
        border: 1px solid var(--fb-warn-border);
        color: var(--fb-warn-text);
        margin-bottom: 0.85rem;
      }

      .fb-field {
        margin-bottom: 0.85rem;
      }

      .fb-label {
        display: block;
        font-size: 0.8125rem;
        font-weight: 700;
        margin-bottom: 0.35rem;
      }

      .fb-type-row {
        display: grid;
        grid-template-columns: repeat(4, 1fr);
        gap: 0.4rem;
      }

      .fb-type-btn {
        min-height: 38px;
        border: 1px solid var(--fb-border);
        border-radius: 0.6rem;
        background: var(--fb-surface);
        color: var(--fb-text);
        font-size: 0.78rem;
        font-weight: 700;
        cursor: pointer;
        padding: 0.35rem 0.25rem;
        transition: border-color 0.15s, background 0.15s, color 0.15s;
      }

      .fb-type-btn[aria-pressed="true"] {
        border-color: var(--fb-primary);
        background: var(--fb-primary);
        color: #ffffff;
      }

      .fb-input,
      .fb-textarea {
        width: 100%;
        border: 1px solid var(--fb-border);
        border-radius: 0.65rem;
        background: var(--fb-surface);
        color: var(--fb-text);
        font: inherit;
        font-size: 0.875rem;
        padding: 0.6rem 0.75rem;
      }

      .fb-textarea {
        min-height: 112px;
        resize: vertical;
        line-height: 1.5;
      }

      .fb-input:focus,
      .fb-textarea:focus {
        outline: 2px solid var(--fb-primary);
        outline-offset: -1px;
        border-color: var(--fb-primary);
      }

      .fb-meta-row {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 0.5rem;
        margin-top: 0.25rem;
        font-size: 0.72rem;
        color: var(--fb-muted);
      }

      .fb-hp {
        position: absolute;
        left: -9999px;
        width: 1px;
        height: 1px;
        opacity: 0;
        pointer-events: none;
      }

      .fb-status-msg {
        font-size: 0.8rem;
        line-height: 1.45;
        min-height: 1.25rem;
        margin-bottom: 0.75rem;
      }

      .fb-status-msg[data-kind="error"] {
        color: var(--fb-danger);
        font-weight: 600;
      }

      .fb-status-msg[data-kind="success"] {
        color: var(--fb-success);
        font-weight: 600;
      }

      .fb-actions {
        display: flex;
        justify-content: flex-end;
        gap: 0.5rem;
      }

      .fb-btn {
        min-height: 40px;
        padding: 0.5rem 1rem;
        border-radius: 0.65rem;
        font-size: 0.85rem;
        font-weight: 700;
        cursor: pointer;
        border: 1px solid transparent;
      }

      .fb-btn-secondary {
        background: var(--fb-surface);
        border-color: var(--fb-border);
        color: var(--fb-text);
      }

      .fb-btn-primary {
        background: var(--fb-primary);
        color: #ffffff;
      }

      .fb-btn-primary:hover:not(:disabled) {
        background: var(--fb-primary-hover);
      }

      .fb-btn:disabled {
        opacity: 0.6;
        cursor: not-allowed;
      }

      .fb-history-toolbar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
        margin-bottom: 0.75rem;
      }

      .fb-history-hint {
        font-size: 0.75rem;
        color: var(--fb-muted);
      }

      .fb-refresh-btn {
        min-height: 34px;
        padding: 0.3rem 0.7rem;
        border-radius: 0.5rem;
        border: 1px solid var(--fb-border);
        background: var(--fb-surface);
        color: var(--fb-text);
        font-size: 0.75rem;
        font-weight: 700;
        cursor: pointer;
      }

      .fb-ticket-list {
        display: flex;
        flex-direction: column;
        gap: 0.65rem;
      }

      .fb-empty {
        text-align: center;
        padding: 2rem 1rem;
        color: var(--fb-muted);
        font-size: 0.85rem;
      }

      .fb-ticket-card {
        border: 1px solid var(--fb-border);
        border-radius: 0.75rem;
        padding: 0.75rem 0.85rem;
        background: var(--fb-surface);
      }

      .fb-ticket-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
        margin-bottom: 0.35rem;
        flex-wrap: wrap;
      }

      .fb-ticket-id {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 0.72rem;
        font-weight: 700;
        color: var(--fb-muted);
      }

      .fb-pill {
        display: inline-block;
        padding: 0.15rem 0.5rem;
        border-radius: 9999px;
        font-size: 0.7rem;
        font-weight: 700;
      }

      .st-new { background: #fef3c7; color: #92400e; }
      .st-triaged { background: #dbeafe; color: #1e40af; }
      .st-progress { background: #e0e7ff; color: #3730a3; }
      .st-done { background: #d1fae5; color: #065f46; }
      .st-closed { background: #e2e8f0; color: #475569; }

      .fb-ticket-summary {
        font-size: 0.85rem;
        font-weight: 600;
        margin: 0.25rem 0;
        word-break: break-word;
      }

      .fb-ticket-time {
        font-size: 0.72rem;
        color: var(--fb-muted);
      }

      .fb-reply-box {
        margin-top: 0.6rem;
        padding: 0.6rem 0.7rem;
        border-radius: 0.55rem;
        background: var(--fb-bg);
        border-left: 3px solid var(--fb-primary);
        font-size: 0.8rem;
        line-height: 1.5;
        white-space: pre-wrap;
        word-break: break-word;
      }

      .fb-reply-head {
        font-size: 0.72rem;
        font-weight: 800;
        color: var(--fb-primary);
        margin-bottom: 0.25rem;
      }

      .fb-details {
        margin-top: 0.45rem;
      }

      .fb-details-summary {
        list-style: none;
        display: inline-flex;
        align-items: center;
        gap: 0.35rem;
        min-height: 28px;
        font-size: 0.76rem;
        font-weight: 700;
        color: var(--fb-primary);
        cursor: pointer;
        user-select: none;
      }

      .fb-details-summary::-webkit-details-marker {
        display: none;
      }

      .fb-details-summary::before {
        content: '▾';
        display: inline-block;
        font-size: 0.78rem;
        transform: rotate(-90deg);
      }

      .fb-details[open] > .fb-details-summary::before {
        transform: rotate(0deg);
      }

      @media (prefers-reduced-motion: no-preference) {
        .fb-details-summary::before {
          transition: transform 0.16s ease;
        }
      }

      .fb-details-body {
        margin-top: 0.35rem;
        padding: 0.55rem 0.7rem;
        border-radius: 0.5rem;
        background: var(--fb-bg);
        border: 1px solid var(--fb-border);
        font-size: 0.8rem;
        line-height: 1.55;
        color: var(--fb-text);
        white-space: pre-wrap;
        word-break: break-word;
      }

      .fb-ticket-card.is-deferred {
        content-visibility: auto;
        contain-intrinsic-size: auto none auto 116px;
      }

      .fb-pagination {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 0.45rem;
        margin-top: 0.25rem;
        padding-top: 0.25rem;
      }

      .fb-pagination-meta {
        font-size: 0.74rem;
        color: var(--fb-muted);
      }

      .fb-load-more-btn {
        width: 100%;
        min-height: 44px;
        padding: 0.55rem 0.9rem;
        border-radius: 0.65rem;
        border: 1px solid var(--fb-border);
        background: var(--fb-card);
        color: var(--fb-text);
        font: inherit;
        font-size: 0.82rem;
        font-weight: 700;
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s;
      }

      .fb-load-more-btn:hover {
        background: var(--fb-bg);
        border-color: var(--fb-primary);
      }

      .fb-load-more-btn:focus-visible {
        outline: 2px solid var(--fb-primary);
        outline-offset: 2px;
      }
    </style>

    <button type="button" class="fb-trigger" id="fbTrigger" aria-label="意見回饋與查看回覆" title="意見回饋">
      <span aria-hidden="true">💬</span>
      <span class="fb-trigger-text">意見回饋</span>
      <span class="fb-badge" id="fbUnreadBadge" aria-label="有未讀開發者回覆"></span>
    </button>

    <dialog id="fbDialog" closedby="any" aria-labelledby="fbTitle">
      <div class="fb-header">
        <div class="fb-title-group">
          <h1 id="fbTitle">💬 意見回饋</h1>
          <p class="fb-subtitle" id="fbContextLine"></p>
        </div>
        <button type="button" class="fb-close-btn" id="fbCloseBtn" aria-label="關閉視窗">✕</button>
      </div>

      <div class="fb-tabs" role="tablist">
        <button type="button" class="fb-tab" id="tabSubmit" role="tab" aria-selected="true" aria-controls="panelSubmit">✍️ 送出意見</button>
        <button type="button" class="fb-tab" id="tabHistory" role="tab" aria-selected="false" aria-controls="panelHistory">📬 我的回饋紀錄</button>
      </div>

      <div class="fb-body">
        <section id="panelSubmit" class="fb-panel" role="tabpanel" aria-labelledby="tabSubmit">
          <div class="fb-notice">
            🔒 免登入即可匿名回饋，系統會自動附帶 App 版本與視窗資訊方便除錯。請勿填寫密碼、金鑰或敏感個資。
          </div>

          <form id="fbForm" novalidate>
            <div class="fb-field">
              <span class="fb-label">回饋類型</span>
              <div class="fb-type-row" role="group" aria-label="回饋類型">
                <button type="button" class="fb-type-btn" data-type="bug" aria-pressed="true">🐛 Bug</button>
                <button type="button" class="fb-type-btn" data-type="feature" aria-pressed="false">💡 建議</button>
                <button type="button" class="fb-type-btn" data-type="ux" aria-pressed="false">✨ 體驗</button>
                <button type="button" class="fb-type-btn" data-type="other" aria-pressed="false">💬 其他</button>
              </div>
            </div>

            <div class="fb-field">
              <label class="fb-label" for="fbSummary">簡短標題（選填）</label>
              <input id="fbSummary" class="fb-input" type="text" maxlength="100" placeholder="例如：手機版新增按鈕不好點">
            </div>

            <div class="fb-field">
              <label class="fb-label" for="fbMessage">詳細說明 *</label>
              <textarea id="fbMessage" class="fb-textarea" maxlength="2000" required placeholder="請描述你遇到的問題、操作步驟，或希望新增的功能..."></textarea>
              <div class="fb-meta-row">
                <span>草稿會自動暫存於本機</span>
                <span id="fbCharCount">0 / 2000</span>
              </div>
            </div>

            <!-- Honeypot 防機器人隱藏欄位 -->
            <input id="fbWebsite" class="fb-hp" type="text" name="website" autocomplete="off" tabindex="-1" aria-hidden="true">

            <div id="fbStatusMsg" class="fb-status-msg" role="status" aria-live="polite"></div>

            <div class="fb-actions">
              <button type="button" class="fb-btn fb-btn-secondary" id="fbCancelBtn">取消</button>
              <button type="submit" class="fb-btn fb-btn-primary" id="fbSubmitBtn">送出回饋</button>
            </div>
          </form>
        </section>

        <section id="panelHistory" class="fb-panel" role="tabpanel" aria-labelledby="tabHistory" hidden>
          <div class="fb-history-toolbar">
            <span class="fb-history-hint">本機與雲端同步的回饋紀錄及開發者回覆</span>
            <button type="button" class="fb-refresh-btn" id="fbRefreshBtn">🔄 重新整理狀態</button>
          </div>
          <div id="fbTicketList" class="fb-ticket-list"></div>
        </section>
      </div>
    </dialog>
  `;

  class WeberFeedbackElement extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open', delegatesFocus: true });
      this.shadowRoot.append(template.content.cloneNode(true));
      this._selectedType = 'bug';
      this._submitting = false;
      this._themeObserver = null;
      this._openDetailsIds = new Set();
      this._loadingDetails = new Set();
      this._failedDetails = new Set();
      this._emptyDetails = new Set();
      this._visibleCount = TICKETS_PAGE_SIZE;
      this._onExternalSync = (e) => {
        this._updateUnreadBadge();
        if (this.$dialog?.open && this.$panelHistory && !this.$panelHistory.hidden) {
          this._renderTicketList();
        }
        if (e?.detail?.addedCount > 0) {
          this._scheduleBackgroundPoll();
        }
      };
    }

    get appName() {
      return this.getAttribute('data-app') || 'Other';
    }

    get effectiveAppVersion() {
      const ext = (this.getAttribute('data-external-version') || '').trim();
      if (ext) return ext;
      return typeof window.APP_VERSION === 'string' ? window.APP_VERSION : 'unknown';
    }

    get endpoint() {
      const override = safeStorageGet(STORAGE_ENDPOINT_OVERRIDE_KEY, '').trim();
      const attr = (this.getAttribute('data-endpoint') || '').trim();
      return (override || attr || DEFAULT_ENDPOINT).replace(/\/+$/, '');
    }

    connectedCallback() {
      this._cacheElements();
      this._syncTheme();
      this._observeTheme();
      this._bindEvents();
      this._restoreDraft();
      this._updateContextLine();
      this._updateUnreadBadge();
      this._scheduleBackgroundPoll();
      window.addEventListener('weber-feedback:synced', this._onExternalSync);
    }

    disconnectedCallback() {
      window.removeEventListener('weber-feedback:synced', this._onExternalSync);
      if (this._themeObserver) {
        this._themeObserver.disconnect();
        this._themeObserver = null;
      }
    }

    _cacheElements() {
      const r = this.shadowRoot;
      this.$trigger = r.getElementById('fbTrigger');
      this.$badge = r.getElementById('fbUnreadBadge');
      this.$dialog = r.getElementById('fbDialog');
      this.$closeBtn = r.getElementById('fbCloseBtn');
      this.$cancelBtn = r.getElementById('fbCancelBtn');
      this.$contextLine = r.getElementById('fbContextLine');
      this.$tabSubmit = r.getElementById('tabSubmit');
      this.$tabHistory = r.getElementById('tabHistory');
      this.$panelSubmit = r.getElementById('panelSubmit');
      this.$panelHistory = r.getElementById('panelHistory');
      this.$form = r.getElementById('fbForm');
      this.$typeBtns = Array.from(r.querySelectorAll('.fb-type-btn'));
      this.$summary = r.getElementById('fbSummary');
      this.$message = r.getElementById('fbMessage');
      this.$charCount = r.getElementById('fbCharCount');
      this.$website = r.getElementById('fbWebsite');
      this.$statusMsg = r.getElementById('fbStatusMsg');
      this.$submitBtn = r.getElementById('fbSubmitBtn');
      this.$refreshBtn = r.getElementById('fbRefreshBtn');
      this.$ticketList = r.getElementById('fbTicketList');
    }

    _syncTheme() {
      const htmlEl = document.documentElement;
      if (htmlEl.classList.contains('dark')) {
        this.setAttribute('data-theme', 'dark');
      } else if (htmlEl.classList.contains('light')) {
        this.setAttribute('data-theme', 'light');
      } else {
        this.removeAttribute('data-theme');
      }
    }

    _observeTheme() {
      if (typeof MutationObserver === 'undefined') return;
      this._themeObserver = new MutationObserver(() => this._syncTheme());
      this._themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class'],
      });
    }

    _updateContextLine() {
      this.$contextLine.textContent = `${this.appName} • ${this.effectiveAppVersion || 'dev'}`;
    }

    _bindEvents() {
      this.$trigger.addEventListener('click', () => this.openModal());
      this.$closeBtn.addEventListener('click', () => this.$dialog.close('close'));
      this.$cancelBtn.addEventListener('click', () => this.$dialog.close('cancel'));

      this.$dialog.addEventListener('close', () => {
        this.$dialog.returnValue = '';
      });

      // Safari 等尚未支援 <dialog closedby="any"> 的瀏覽器補齊點擊遮罩關閉
      if (!('closedBy' in HTMLDialogElement.prototype)) {
        const isOutside = (e) => {
          const rect = this.$dialog.getBoundingClientRect();
          return (
            e.clientX < rect.left ||
            e.clientX > rect.right ||
            e.clientY < rect.top ||
            e.clientY > rect.bottom
          );
        };
        let pressedOutside = false;
        this.$dialog.addEventListener('pointerdown', (e) => {
          pressedOutside = isOutside(e);
        });
        this.$dialog.addEventListener('pointerup', (e) => {
          if (pressedOutside && isOutside(e)) {
            this.$dialog.close('backdrop');
          }
          pressedOutside = false;
        });
      }

      this.$tabSubmit.addEventListener('click', () => this._switchTab('submit'));
      this.$tabHistory.addEventListener('click', () => {
        this._switchTab('history');
        this._markAllRead();
        this._renderTicketList();
        this._refreshTickets(false);
      });

      this.$typeBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          this._selectedType = btn.dataset.type || 'other';
          this.$typeBtns.forEach((b) => {
            b.setAttribute('aria-pressed', b === btn ? 'true' : 'false');
          });
          this._saveDraft();
        });
      });

      const onDraftChange = () => {
        this.$charCount.textContent = `${this.$message.value.length} / 2000`;
        this._saveDraft();
      };
      this.$summary.addEventListener('input', onDraftChange);
      this.$message.addEventListener('input', onDraftChange);

      this.$form.addEventListener('submit', (e) => {
        e.preventDefault();
        this._handleSubmit();
      });

      this.$refreshBtn.addEventListener('click', () => this._refreshTickets(true));

      this.$ticketList.addEventListener(
        'toggle',
        (e) => {
          const details = e.target;
          if (!(details instanceof HTMLDetailsElement)) return;
          const ticketId = details.dataset.ticketId;
          if (!ticketId) return;
          if (details.open) {
            this._openDetailsIds.add(ticketId);
            const ticket = loadTickets().find((t) => t.ticketId === ticketId);
            if (
              ticket &&
              !ticket.message &&
              !this._loadingDetails.has(ticketId) &&
              !this._emptyDetails.has(ticketId)
            ) {
              this._fetchTicketMessageOnDemand(ticketId);
            }
          } else {
            this._openDetailsIds.delete(ticketId);
          }
        },
        { capture: true }
      );

      this.$ticketList.addEventListener('click', (e) => {
        const actionBtn = e.target instanceof Element ? e.target.closest('button[data-action]') : null;
        if (!actionBtn) return;
        const action = actionBtn.dataset.action;
        if (action === 'load-more') {
          const prevVisible = this._visibleCount;
          this._visibleCount += TICKETS_PAGE_SIZE;
          this._renderTicketList();
          if (e.detail === 0) {
            const cards = this.$ticketList.querySelectorAll('.fb-ticket-card');
            const targetFocus =
              cards[prevVisible]?.querySelector('.fb-details-summary') ||
              this.$ticketList.querySelector('.fb-load-more-btn');
            targetFocus?.focus();
          }
        } else if (action === 'collapse-list') {
          this._visibleCount = TICKETS_PAGE_SIZE;
          this._renderTicketList();
          this.shadowRoot.querySelector('.fb-body')?.scrollTo({ top: 0 });
          if (e.detail === 0) {
            this.$ticketList.querySelector('button[data-action="load-more"]')?.focus();
          }
        }
      });
    }

    openModal(preferredTab) {
      this._visibleCount = TICKETS_PAGE_SIZE;
      this._updateContextLine();
      this._setStatus('', '');
      if (preferredTab === 'submit') {
        this._switchTab('submit');
      } else if (preferredTab === 'history') {
        this._switchTab('history');
        this._markAllRead();
        this._renderTicketList();
        this._refreshTickets(false);
      } else {
        const hasUnread = loadTickets().some((t) => t.unread);
        if (hasUnread) {
          this._switchTab('history');
          this._markAllRead();
          this._renderTicketList();
          this._refreshTickets(false);
        } else {
          this._switchTab('submit');
        }
      }
      if (!this.$dialog.open) {
        this.$dialog.showModal();
      }
    }

    _switchTab(tab) {
      const isSubmit = tab === 'submit';
      this.$tabSubmit.setAttribute('aria-selected', isSubmit ? 'true' : 'false');
      this.$tabHistory.setAttribute('aria-selected', isSubmit ? 'false' : 'true');
      this.$panelSubmit.hidden = !isSubmit;
      this.$panelHistory.hidden = isSubmit;
    }

    _setStatus(text, kind) {
      this.$statusMsg.textContent = text;
      if (kind) this.$statusMsg.setAttribute('data-kind', kind);
      else this.$statusMsg.removeAttribute('data-kind');
    }

    _saveDraft() {
      const key = `${STORAGE_DRAFT_KEY}_${this.appName}`;
      safeStorageSet(
        key,
        JSON.stringify({
          type: this._selectedType,
          summary: this.$summary.value,
          message: this.$message.value,
        })
      );
    }

    _restoreDraft() {
      const key = `${STORAGE_DRAFT_KEY}_${this.appName}`;
      try {
        const draft = JSON.parse(safeStorageGet(key, 'null'));
        if (!draft || typeof draft !== 'object') return;
        if (draft.type) {
          this._selectedType = draft.type;
          this.$typeBtns.forEach((b) => {
            b.setAttribute('aria-pressed', b.dataset.type === draft.type ? 'true' : 'false');
          });
        }
        if (typeof draft.summary === 'string') this.$summary.value = draft.summary;
        if (typeof draft.message === 'string') {
          this.$message.value = draft.message;
          this.$charCount.textContent = `${draft.message.length} / 2000`;
        }
      } catch {
        // 忽略損壞草稿
      }
    }

    _clearDraft() {
      const key = `${STORAGE_DRAFT_KEY}_${this.appName}`;
      try {
        localStorage.removeItem(key);
      } catch {
        // ignore
      }
    }

    async _handleSubmit() {
      if (this._submitting) return;
      const message = this.$message.value.trim();
      const title = this.$summary.value.trim();

      if (message.length < 3) {
        this._setStatus('請至少輸入 3 個字的詳細說明。', 'error');
        this.$message.focus();
        return;
      }

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this._setStatus('目前處於離線狀態，草稿已暫存，恢復連線後即可送出。', 'error');
        return;
      }

      const endpoint = this.endpoint;
      if (!endpoint) {
        this._setStatus(
          '回饋服務尚未設定 Worker 網址（請在 feedback-widget.js 填入 DEFAULT_ENDPOINT）。',
          'error'
        );
        return;
      }

      this._submitting = true;
      this.$submitBtn.disabled = true;
      this.$submitBtn.textContent = '送出中...';
      this._setStatus('', '');

      try {
        const isExternalContext =
          this.hasAttribute('data-external-version') || this.hasAttribute('data-deep-link');
        const pageUrl = isExternalContext
          ? `${window.location.origin}${window.location.pathname}?feedback=${encodeURIComponent(this.appName)}`
          : `${window.location.origin}${window.location.pathname}`;
        const res = await fetch(`${endpoint}/api/feedback`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            app: this.appName,
            type: this._selectedType,
            title,
            message,
            appVersion: this.effectiveAppVersion,
            pageUrl,
            viewport: `${window.innerWidth}x${window.innerHeight}`,
            website: this.$website.value,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          throw new Error(data.error || `送出失敗（HTTP ${res.status}）`);
        }

        const tickets = loadTickets();
        tickets.unshift({
          ticketId: data.ticketId,
          app: this.appName,
          type: this._selectedType,
          summary: title || message.split('\n')[0].slice(0, 60),
          message,
          createdAt: data.createdAt || new Date().toISOString(),
          status: 'new',
          reply: null,
          repliedAt: null,
          lastCheckedAt: Date.now(),
          unread: false,
          readAt: 0,
        });
        const saved = saveTickets(tickets);
        emitTicketsChanged('submit', saved);

        this.$summary.value = '';
        this.$message.value = '';
        this.$charCount.textContent = '0 / 2000';
        this._clearDraft();

        this._setStatus(
          `✅ 已收到你的回饋（編號 ${data.ticketId}）！之後可隨時到「我的回饋紀錄」查看進度與回覆。`,
          'success'
        );
      } catch (err) {
        this._setStatus(err?.message || '送出失敗，請稍後再試（草稿已保留）。', 'error');
      } finally {
        this._submitting = false;
        this.$submitBtn.disabled = false;
        this.$submitBtn.textContent = '送出回饋';
      }
    }

    _updateUnreadBadge() {
      const count = loadTickets().filter((t) => t.unread).length;
      if (count > 0) {
        this.$badge.textContent = count > 9 ? '9+' : String(count);
        this.$badge.setAttribute('data-visible', 'true');
      } else {
        this.$badge.textContent = '';
        this.$badge.removeAttribute('data-visible');
      }
    }

    _markAllRead() {
      const tickets = loadTickets();
      const now = Date.now();
      let changed = false;
      for (const t of tickets) {
        if (t.unread) {
          t.unread = false;
          t.readAt = now;
          changed = true;
        }
      }
      if (changed) {
        const saved = saveTickets(tickets);
        this._updateUnreadBadge();
        emitTicketsChanged('read', saved);
      }
    }

    _renderTicketList() {
      const tickets = loadTickets();
      if (tickets.length === 0) {
        this.$ticketList.innerHTML =
          '<div class="fb-empty">尚無回饋紀錄。歡迎隨時提出問題或功能建議！</div>';
        return;
      }

      const total = tickets.length;
      const visibleLimit = Math.min(total, Math.max(TICKETS_PAGE_SIZE, this._visibleCount));

      const cardsHtml = tickets
        .slice(0, visibleLimit)
        .map((t, idx) => {
          const st = statusMeta(t.status);
          const isOpen = this._openDetailsIds.has(t.ticketId);
          let detailBody = '';
          if (t.message) {
            detailBody = escapeHtml(t.message);
          } else if (this._loadingDetails.has(t.ticketId)) {
            detailBody = '載入詳細說明中…';
          } else if (this._failedDetails.has(t.ticketId)) {
            detailBody = '暫時無法載入詳細說明，請稍後收合再試。';
          } else if (this._emptyDetails.has(t.ticketId)) {
            detailBody = '此筆紀錄無額外詳細說明。';
          } else {
            detailBody = '展開後將自動載入詳細說明…';
          }
          const detailsHtml = `
            <details class="fb-details" data-ticket-id="${escapeHtml(t.ticketId)}"${isOpen ? ' open' : ''}>
              <summary class="fb-details-summary">查看詳細說明</summary>
              <div class="fb-details-body">${detailBody}</div>
            </details>
          `;
          const replyHtml = t.reply
            ? `<div class="fb-reply-box"><div class="fb-reply-head">💬 開發者回覆 ${escapeHtml(
                formatLocalTime(t.repliedAt)
              )}</div>${escapeHtml(t.reply)}</div>`
            : '';
          return `
            <article class="fb-ticket-card${idx >= 6 ? ' is-deferred' : ''}">
              <div class="fb-ticket-top">
                <span class="fb-ticket-id">${escapeHtml(t.ticketId)} • ${escapeHtml(t.app)}</span>
                <span class="fb-pill ${st.cls}">${escapeHtml(st.label)}</span>
              </div>
              <div class="fb-ticket-summary">${escapeHtml(t.summary)}</div>
              <div class="fb-ticket-time">提交於 ${escapeHtml(formatLocalTime(t.createdAt))}</div>
              ${detailsHtml}
              ${replyHtml}
            </article>
          `;
        })
        .join('');

      let paginationHtml = '';
      if (visibleLimit < total) {
        const remaining = total - visibleLimit;
        const nextStep = Math.min(TICKETS_PAGE_SIZE, remaining);
        paginationHtml = `
          <div class="fb-pagination">
            <span class="fb-pagination-meta">已顯示 ${visibleLimit} / ${total} 筆紀錄</span>
            <button type="button" class="fb-load-more-btn" data-action="load-more">顯示更多（再展開 ${nextStep} 筆，尚餘 ${remaining} 筆）</button>
          </div>
        `;
      } else if (total > TICKETS_PAGE_SIZE) {
        paginationHtml = `
          <div class="fb-pagination">
            <span class="fb-pagination-meta">已顯示全部 ${total} 筆紀錄</span>
            <button type="button" class="fb-load-more-btn" data-action="collapse-list">收合為最近 ${TICKETS_PAGE_SIZE} 筆</button>
          </div>
        `;
      }

      this.$ticketList.innerHTML = cardsHtml + paginationHtml;
    }

    async _fetchTicketMessageOnDemand(ticketId) {
      const endpoint = this.endpoint;
      if (!endpoint || !ticketId) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this._failedDetails.add(ticketId);
        this._renderTicketList();
        return;
      }

      this._loadingDetails.add(ticketId);
      this._failedDetails.delete(ticketId);
      this._renderTicketList();

      try {
        const res = await fetch(
          `${endpoint}/api/feedback/${encodeURIComponent(ticketId)}?includeMessage=1`,
          { method: 'GET' }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const msg = typeof data?.message === 'string' ? data.message.trim() : '';
        if (msg) {
          const tickets = loadTickets();
          const idx = tickets.findIndex((t) => t.ticketId === ticketId);
          if (idx >= 0) {
            tickets[idx] = { ...tickets[idx], message: msg };
            const saved = saveTickets(tickets);
            emitTicketsChanged('detail', saved);
          }
          this._emptyDetails.delete(ticketId);
        } else {
          this._emptyDetails.add(ticketId);
        }
      } catch (_err) {
        this._failedDetails.add(ticketId);
      } finally {
        this._loadingDetails.delete(ticketId);
        if (this.$dialog?.open && this.$panelHistory && !this.$panelHistory.hidden) {
          this._renderTicketList();
        }
      }
    }

    async _refreshTickets(force) {
      const endpoint = this.endpoint;
      if (!endpoint) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      const tickets = loadTickets();
      if (tickets.length === 0) return;

      const now = Date.now();
      const targets = tickets.filter((t) => {
        if (force) return true;
        // 已結案且已有回覆的不必重複背景輪詢
        if ((t.status === 'completed' || t.status === 'not_planned') && t.reply) return false;
        return !t.lastCheckedAt || now - t.lastCheckedAt >= POLL_COOLDOWN_MS;
      });
      if (targets.length === 0) return;

      if (this.$refreshBtn) {
        this.$refreshBtn.disabled = true;
        this.$refreshBtn.textContent = '查詢中...';
      }

      let updated = false;
      let semanticChanged = false;
      for (const ticket of targets.slice(0, 5)) {
        try {
          const res = await fetch(
            `${endpoint}/api/feedback/${encodeURIComponent(ticket.ticketId)}`
          );
          if (!res.ok) continue;
          const data = await res.json();
          if (!data.ok) continue;

          const hasNewReply =
            Boolean(data.reply) &&
            (data.reply !== ticket.reply || data.repliedAt !== ticket.repliedAt);
          const statusChanged = data.status && data.status !== ticket.status;

          ticket.status = data.status || ticket.status;
          ticket.reply = data.reply ?? ticket.reply;
          ticket.repliedAt = data.repliedAt ?? ticket.repliedAt;
          ticket.lastCheckedAt = Date.now();
          if ((hasNewReply || statusChanged) && !this.$dialog.open) {
            ticket.unread = true;
          }
          if (hasNewReply || statusChanged) {
            semanticChanged = true;
          }
          updated = true;
        } catch {
          // 靜默忽略單筆網路錯誤
        }
      }

      if (updated) {
        const saved = saveTickets(tickets);
        this._updateUnreadBadge();
        if (this.$dialog.open && !this.$panelHistory.hidden) {
          this._renderTicketList();
        }
        if (semanticChanged) {
          emitTicketsChanged('refresh', saved);
        }
      }

      if (this.$refreshBtn) {
        this.$refreshBtn.disabled = false;
        this.$refreshBtn.textContent = '🔄 重新整理狀態';
      }
    }

    _scheduleBackgroundPoll() {
      const run = () => this._refreshTickets(false);
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(run, { timeout: 4000 });
      } else {
        setTimeout(run, 2500);
      }
    }
  }

  customElements.define('weber-feedback', WeberFeedbackElement);

  // 跨 App 雲端備份同步橋接 API（供 LifeSchedule 等支援雲端備份的 App 呼叫）
  window.WeberFeedback = {
    STORAGE_KEY: STORAGE_TICKETS_KEY,
    exportTickets() {
      return loadTickets();
    },
    hasRemoteUpdates(remoteTickets) {
      if (!Array.isArray(remoteTickets) || remoteTickets.length === 0) return false;
      const local = loadTickets();
      const { changed } = computeMergedTickets(local, remoteTickets);
      return changed;
    },
    mergeTickets(remoteTickets) {
      if (!Array.isArray(remoteTickets) || remoteTickets.length === 0) {
        return { changed: false, addedCount: 0, updatedCount: 0, tickets: loadTickets() };
      }
      const local = loadTickets();
      const { mergedList, changed, addedCount, updatedCount } = computeMergedTickets(local, remoteTickets);
      if (changed) {
        saveTickets(mergedList);
        try {
          window.dispatchEvent(
            new CustomEvent('weber-feedback:synced', {
              detail: { addedCount, updatedCount, tickets: mergedList },
              bubbles: true,
              composed: true,
            })
          );
        } catch {
          // ignore
        }
      }
      return { changed, addedCount, updatedCount, tickets: mergedList };
    },
  };

  // 自動掛載：讀取引入本檔的 <script data-app="..." data-position="..." data-endpoint="...">
  // 若網址帶有 ?feedback=<AppName>&ver=<Version>，則自動切換身分並開啟回饋視窗（供離線 App 外開使用）
  const currentScript = document.currentScript;
  function mountWidget() {
    if (document.querySelector('weber-feedback')) return;
    const el = document.createElement('weber-feedback');
    let app = currentScript?.getAttribute('data-app') || 'Other';
    const position = currentScript?.getAttribute('data-position') || 'bottom-left';
    const endpoint = currentScript?.getAttribute('data-endpoint') || '';

    let autoOpenTab = '';
    try {
      const params = new URLSearchParams(window.location.search);
      const reqApp = (params.get('feedback') || '').trim();
      if (reqApp && DEEP_LINK_ALLOWED_APPS.has(reqApp)) {
        app = reqApp;
        el.setAttribute('data-deep-link', '1');
        const rawVer = params.get('ver') || params.get('appVersion') || '';
        const safeVer = rawVer.replace(/[\u0000-\u001F\u007F]+/g, ' ').trim().slice(0, 64);
        if (safeVer) {
          el.setAttribute('data-external-version', safeVer);
        }
        const reqTab = (params.get('tab') || '').trim().toLowerCase();
        autoOpenTab = reqTab === 'history' ? 'history' : 'submit';

        params.delete('feedback');
        params.delete('ver');
        params.delete('appVersion');
        params.delete('tab');
        const nextSearch = params.toString();
        const cleanUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash || ''}`;
        if (typeof window.history?.replaceState === 'function') {
          window.history.replaceState(null, '', cleanUrl);
        }
      }
    } catch {
      // 忽略網址參數解析異常
    }

    el.setAttribute('data-app', app);
    el.setAttribute('data-position', position);
    if (endpoint) el.setAttribute('data-endpoint', endpoint);
    document.body.appendChild(el);
    if (autoOpenTab) {
      requestAnimationFrame(() => el.openModal(autoOpenTab));
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountWidget, { once: true });
  } else {
    mountWidget();
  }
})();
