import hljs from 'highlight.js/lib/common';
import { Marked } from 'marked';
import type {
  ActivityStep,
  CatalogModel,
  ChatMessage,
  ContextAttachment,
  ImageAttachment,
  LiveStatus,
  McpServerConfig,
  ProviderVendor,
  SamplingSettings,
  StateSnapshot,
  ToolCallRecord,
} from '../types';

declare function acquireVsCodeApi(): {
  postMessage: (msg: any) => void;
  getState: () => any;
  setState: (state: any) => void;
};

const vscode = acquireVsCodeApi();

// Clean monochrome SVG icons (Lucide-inspired, 1.65px stroke)
const IC = {
  sidebar: `<svg class="ic" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/></svg>`,
  plus: `<svg class="ic" viewBox="0 0 24 24"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>`,
  refresh: `<svg class="ic ic-sm" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`,
  plug: `<svg class="ic" viewBox="0 0 24 24"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>`,
  camera: `<svg class="ic" viewBox="0 0 24 24"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>`,
  fileText: `<svg class="ic" viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`,
  minimize: `<svg class="ic" viewBox="0 0 24 24"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`,
  download: `<svg class="ic" viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  sliders: `<svg class="ic" viewBox="0 0 24 24"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`,
  scissors: `<svg class="ic ic-sm" viewBox="0 0 24 24"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>`,
  alert: `<svg class="ic ic-sm" viewBox="0 0 24 24"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  image: `<svg class="ic ic-sm" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`,
  terminal: `<svg class="ic ic-sm" viewBox="0 0 24 24"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`,
  send: `<svg class="ic" viewBox="0 0 24 24"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`,
  stop: `<svg class="ic" viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1.5"/></svg>`,
  edit: `<svg class="ic ic-sm" viewBox="0 0 24 24"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  trash: `<svg class="ic ic-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>`,
  cube: `<svg class="ic" viewBox="0 0 24 24"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>`,
  x: `<svg class="ic" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
  check: `<svg class="ic ic-sm" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>`,
  undo: `<svg class="ic ic-sm" viewBox="0 0 24 24"><path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/></svg>`,
  book: `<svg class="ic" viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>`,
};

const marked = new Marked({ gfm: true, breaks: true });
const codeBlockStore = new Map<string, { code: string; lang: string }>();

function renderMarkdown(mdText: string, messageId: string): string {
  if (!mdText) return '';
  let blockIdx = 0;

  const renderer = {
    codespan(token: { text: string }) {
      const raw = token.text || '';
      const fileMatch =
        /^([A-Za-z0-9_.\-/\\]+\.(?:ts|tsx|js|jsx|py|lua|luau|json|md|css|html|toml|yml|yaml|rs|go|cpp|c|h|cs|sql|sh|ps1))(?::(\d+))?$/.exec(
          raw.trim()
        );
      if (fileMatch) {
        const fp = fileMatch[1];
        const ln = fileMatch[2] || '';
        return `<code class="file-link-code" data-open-file="${escapeHtml(fp)}" ${ln ? `data-open-line="${ln}"` : ''} title="Kliknij, aby otworzyć w VS Code">${escapeHtml(raw)}</code>`;
      }
      return `<code>${escapeHtml(raw)}</code>`;
    },
    code(token: { text: string; lang?: string }) {
      const lang = (token.lang || '').trim().split(/\s+/)[0] || '';
      const rawCode = token.text || '';
      const key = `${messageId}:${blockIdx++}`;
      codeBlockStore.set(key, { code: rawCode, lang });

      let highlighted = escapeHtml(rawCode);
      try {
        if (lang && hljs.getLanguage(lang)) {
          highlighted = hljs.highlight(rawCode, { language: lang }).value;
        } else if (rawCode.length < 15000) {
          highlighted = hljs.highlightAuto(rawCode).value;
        }
      } catch {
        // fallback
      }

      return `
        <div class="code-block-wrap">
          <div class="code-block-header">
            <span class="code-block-lang">${escapeHtml(lang || 'text')}</span>
            <div class="code-block-actions">
              <button class="code-btn" data-code-action="copy" data-code-key="${key}">Kopiuj</button>
              <button class="code-btn" data-code-action="insert" data-code-key="${key}">Wstaw</button>
              <button class="code-btn" data-code-action="diff" data-code-key="${key}">Diff</button>
              <button class="code-btn" data-code-action="newfile" data-code-key="${key}">Nowy plik</button>
            </div>
          </div>
          <pre><code class="hljs">${highlighted}</code></pre>
        </div>
      `;
    },
  };

  marked.use({ renderer: renderer as any });
  return marked.parse(mdText) as string;
}

let appState: StateSnapshot | null = null;
let sidebarOpen = false;
let historyFilter = '';
let pendingImages: ImageAttachment[] = [];
let pendingAttachments: ContextAttachment[] = [];
let draftText = '';
let editingMessageId: string | null = null;
let editingMessageDraft = '';
let activeModal: null | 'mcp' | 'models' | 'prompt' | 'usage' | 'obsidian' = null;
let lightboxImage: ImageAttachment | null = null;
let lightboxCompareMode = false;
let lightboxCompareLeftId: string | null = null;
let lightboxCompareRightId: string | null = null;
let lightboxSliderPct = 50;
let mentionOpen = false;
let mentionQuery = '';
let mentionFiles: string[] = [];
let mentionIndex = 0;
let mentionDebounce: number | null = null;
let queuedMessages: Array<{
  id: string;
  text: string;
  images: ImageAttachment[];
  attachments: ContextAttachment[];
}> = [];
let userManuallyStopped = false;
let liveTimerInterval: number | null = null;
let toastInfo: { text: string; level: 'info' | 'warn' | 'error' } | null = null;
let toastTimer: number | null = null;
let openThinkingIds = new Set<string>();
let openToolIds = new Set<string>();
let streamRenderScheduled = false;
let lastRenderedSessionId: string | null = null;

const root = document.getElementById('app')!;
const appIconUri = root.getAttribute('data-icon-uri') || '';
const appVersion = root.getAttribute('data-version') || '';

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatNum(n: number): string {
  return Math.round(n).toLocaleString('pl-PL');
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatResetCountdown(resetAt?: number): string {
  if (!resetAt) return '—';
  const diff = resetAt - Date.now();
  if (diff <= 0) return 'teraz';
  const totalMin = Math.ceil(diff / 60000);
  const days = Math.floor(totalMin / (60 * 24));
  const hours = Math.floor((totalMin % (60 * 24)) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function showToast(text: string, level: 'info' | 'warn' | 'error' = 'info') {
  toastInfo = { text, level };
  renderToastOnly();
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastInfo = null;
    renderToastOnly();
  }, 4200);
}

function renderToastOnly() {
  const existing = document.querySelector('.toast');
  if (existing) existing.remove();
  if (!toastInfo) return;
  const el = document.createElement('div');
  el.className = `toast ${toastInfo.level}`;
  el.textContent = toastInfo.text;
  document.body.appendChild(el);
}

function scrollFeedToBottom() {
  const feed = document.getElementById('chat-feed');
  if (!feed) return;
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 180;
  if (nearBottom) feed.scrollTop = feed.scrollHeight;
}

function forceScrollFeedToBottom() {
  const feed = document.getElementById('chat-feed');
  if (feed) feed.scrollTop = feed.scrollHeight;
}

function scheduleStreamPatch(messageId: string) {
  if (streamRenderScheduled) return;
  streamRenderScheduled = true;
  requestAnimationFrame(() => {
    streamRenderScheduled = false;
    if (!appState) return;
    const msg = appState.activeSession.messages.find((m) => m.id === messageId);
    if (!msg) return;

    const msgEl = document.querySelector(`[data-msg-id="${messageId}"]`);
    if (!msgEl) {
      render();
      forceScrollFeedToBottom();
      return;
    }

    const thinkContainer = msgEl.querySelector('.thinking-slot');
    if (thinkContainer && msg.thinking) {
      const wasOpen = openThinkingIds.has(messageId) || !msg.content;
      thinkContainer.innerHTML = renderThinkingHtml(msg, wasOpen, true);
      const bodyEl = thinkContainer.querySelector('.thinking-body');
      if (bodyEl) bodyEl.scrollTop = bodyEl.scrollHeight;
    }

    const activityContainer = msgEl.querySelector('.activity-slot');
    if (activityContainer) {
      const savedToolScrolls = new Map<string, number>();
      activityContainer.querySelectorAll<HTMLElement>('details[data-tool-id]').forEach((el) => {
        const id = el.getAttribute('data-tool-id');
        const body = el.querySelector<HTMLElement>('.tool-body');
        if (id && body) savedToolScrolls.set(id, body.scrollTop);
      });
      activityContainer.innerHTML = renderActivityTimelineHtml(msg);
      activityContainer.querySelectorAll<HTMLElement>('details[data-tool-id]').forEach((el) => {
        const id = el.getAttribute('data-tool-id');
        const body = el.querySelector<HTMLElement>('.tool-body');
        if (id && body && savedToolScrolls.has(id)) {
          body.scrollTop = savedToolScrolls.get(id)!;
        }
      });
    }

    const toolsContainer = msgEl.querySelector('.tools-slot');
    if (toolsContainer) {
      const savedToolScrolls = new Map<string, number>();
      toolsContainer.querySelectorAll<HTMLElement>('details[data-tool-id]').forEach((el) => {
        const id = el.getAttribute('data-tool-id');
        const body = el.querySelector<HTMLElement>('.tool-body');
        if (id && body) savedToolScrolls.set(id, body.scrollTop);
      });
      toolsContainer.innerHTML = renderUnlinkedToolsHtml(msg);
      toolsContainer.querySelectorAll<HTMLElement>('details[data-tool-id]').forEach((el) => {
        const id = el.getAttribute('data-tool-id');
        const body = el.querySelector<HTMLElement>('.tool-body');
        if (id && body && savedToolScrolls.has(id)) {
          body.scrollTop = savedToolScrolls.get(id)!;
        }
      });
    }

    const imgContainer = msgEl.querySelector('.images-slot');
    if (imgContainer) {
      imgContainer.innerHTML = renderImagesHtml(msg.images);
    }

    const contentEl = msgEl.querySelector('.msg-content');
    if (contentEl) {
      contentEl.innerHTML = renderMarkdown(msg.content, msg.id);
    }

    scrollFeedToBottom();
  });
}

function renderThinkingHtml(
  msg: ChatMessage,
  isOpen: boolean,
  isStreaming: boolean
): string {
  if (!msg.thinking) return '';
  const sec = msg.thinkingMs ? `${(msg.thinkingMs / 1000).toFixed(1)}s` : '';
  const label =
    isStreaming && !msg.content
      ? 'Thinking...'
      : `Thinking${sec ? ` · ${sec}` : ''}`;
  return `
    <details class="thinking-box" data-think-id="${msg.id}" ${isOpen ? 'open' : ''}>
      <summary>
        ${isStreaming && !msg.content ? '<span class="status-dot connecting"></span>' : ''}
        <span>${label}</span>
        <span style="margin-left:auto;font-size:11px;font-family:var(--mono);opacity:0.7">${formatCompactTokens(Math.ceil(msg.thinking.length / 3.6))} tok</span>
      </summary>
      <div class="thinking-body">${escapeHtml(msg.thinking)}</div>
    </details>
  `;
}

function renderInlineDiffHtml(args: Record<string, unknown>): string {
  const edits = Array.isArray(args?.edits) ? args.edits : [];
  if (edits.length === 0) return '';
  return `<div class="inline-diff">${edits
    .map((ed: any) => {
      const delText = String(ed?.target || '')
        .split(/\r?\n/)
        .map((l) => `- ${l}`)
        .join('\n');
      const addText = String(ed?.replacement || '')
        .split(/\r?\n/)
        .map((l) => `+ ${l}`)
        .join('\n');
      return `<div class="inline-diff-block"><div class="inline-diff-del">${escapeHtml(delText)}</div><div class="inline-diff-add">${escapeHtml(addText)}</div></div>`;
    })
    .join('')}</div>`;
}

function renderSingleToolCard(tc: ToolCallRecord): string {
  const statusIcon =
    tc.status === 'running' || tc.status === 'awaiting_approval'
      ? '<span class="status-dot connecting"></span>'
      : tc.status === 'done'
        ? '<span class="status-dot connected"></span>'
        : '<span class="status-dot error"></span>';
  const dur =
    tc.status === 'awaiting_approval'
      ? 'oczekuje na zgodę'
      : tc.status === 'rejected'
        ? 'odrzucono'
        : tc.durationMs !== undefined
          ? `${tc.durationMs}ms`
          : '...';
  const filePathArg =
    tc.serverId === 'workspace' && typeof tc.args?.path === 'string'
      ? tc.args.path
      : '';
  const outStr = tc.error
    ? `${tc.status === 'rejected' ? 'ODRZUCONO' : 'BŁĄD'}: ${tc.error}`
    : (tc.resultText || '').slice(0, 4000);
  const isEditDiff =
    tc.serverId === 'workspace' &&
    tc.toolName === 'edit_file' &&
    Array.isArray(tc.args?.edits);
  const bodyHtml = isEditDiff
    ? `${renderInlineDiffHtml(tc.args)}<div style="margin-top:8px;"><strong>Wynik:</strong>\n${escapeHtml(outStr)}</div>`
    : `<strong>Argumenty:</strong>\n${escapeHtml(JSON.stringify(tc.args || {}, null, 2))}\n\n<strong>Wynik:</strong>\n${escapeHtml(outStr)}`;
  const isOpen = openToolIds.has(tc.id);
  return `
    <details class="tool-card" data-tool-id="${escapeHtml(tc.id)}" ${isOpen ? 'open' : ''}>
      <summary>
        <span style="display:inline-flex;align-items:center;gap:7px;min-width:0;">
          ${statusIcon}
          <span class="tool-name">${escapeHtml(tc.serverId)}.${escapeHtml(tc.toolName)}</span>
          ${
            filePathArg
              ? `<span class="file-link" data-open-file="${escapeHtml(filePathArg)}" title="Otwórz w VS Code" style="font-family:var(--mono);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(filePathArg)}</span>`
              : ''
          }
        </span>
        <span style="font-size:11px;font-family:var(--mono);color:var(--muted)">${dur}</span>
      </summary>
      <div class="tool-body">${bodyHtml}</div>
    </details>
  `;
}

function renderActivityTimelineHtml(msg: ChatMessage): string {
  const log: ActivityStep[] = msg.activityLog || [];
  if (log.length === 0) return '';
  const toolMap = new Map<string, ToolCallRecord>();
  for (const tc of msg.toolCalls || []) {
    toolMap.set(tc.id, tc);
  }

  return `<div class="activity-timeline">${log
    .map((act) => {
      const iconHtml =
        act.status === 'running'
          ? `<span class="live-pulse"></span>`
          : act.status === 'error'
            ? `<span class="activity-icon error">${IC.x}</span>`
            : `<span class="activity-icon done">${IC.check}</span>`;

      const timeHtml =
        act.status === 'running'
          ? `<span class="live-timer" data-live-started="${act.startedAt}">${Math.max(0, (Date.now() - act.startedAt) / 1000).toFixed(1)}s</span>`
          : act.durationMs && act.durationMs >= 100
            ? `<span class="activity-dur">${(act.durationMs / 1000).toFixed(1)}s</span>`
            : act.durationMs && act.durationMs > 0
              ? `<span class="activity-dur">${act.durationMs}ms</span>`
              : '';

      const linkedTool = act.toolCallId ? toolMap.get(act.toolCallId) : undefined;
      const rowClasses = [
        'activity-row',
        act.status === 'running' ? 'is-running' : '',
        act.status === 'error' ? 'is-error' : '',
        act.phase === 'note' ? 'is-note' : '',
      ]
        .filter(Boolean)
        .join(' ');

      return `
        <div class="${rowClasses}">
          <div class="activity-line">
            ${act.phase === 'note' ? '' : iconHtml}
            ${act.phase !== 'note' && act.step > 0 ? `<span class="live-step">Krok ${act.step}</span>` : ''}
            <span class="activity-text">${escapeHtml(act.text)}</span>
            ${timeHtml}
          </div>
          ${linkedTool ? `<div class="activity-tool-wrap">${renderSingleToolCard(linkedTool)}</div>` : ''}
        </div>
      `;
    })
    .join('')}</div>`;
}

function renderUnlinkedToolsHtml(msg: ChatMessage): string {
  const tcs = msg.toolCalls || [];
  if (tcs.length === 0) return '';
  const linkedIds = new Set(
    (msg.activityLog || []).map((a) => a.toolCallId).filter(Boolean)
  );
  const unlinked = tcs.filter((tc) => !linkedIds.has(tc.id));
  if (unlinked.length === 0) return '';
  return `<div class="tools-list">${unlinked.map(renderSingleToolCard).join('')}</div>`;
}

function renderImagesHtml(images?: ImageAttachment[]): string {
  if (!images || images.length === 0) return '';
  return `<div class="image-gallery">${images
    .map(
      (img) => `
      <div class="image-card" data-lightbox-id="${escapeHtml(img.id)}">
        <img src="${img.dataUrl}" alt="${escapeHtml(img.name)}" />
        <div class="image-caption">${escapeHtml(img.name)}</div>
      </div>
    `
    )
    .join('')}</div>`;
}

function renderStatsHtml(msg: ChatMessage): string {
  if (!msg.stats) return '';
  const s = msg.stats;
  const est = s.estimated ? '~' : '';
  const parts = [
    `${est}${formatNum(s.inputTokens)} in`,
    `${est}${formatNum(s.outputTokens)} out`,
    `${est}${formatNum(s.totalTokens)} tok`,
  ];
  if (s.ttftMs !== undefined) parts.push(`${(s.ttftMs / 1000).toFixed(2)}s TTFT`);
  if (s.tokensPerSecond !== undefined) parts.push(`${s.tokensPerSecond} tok/s`);
  if (s.costUsd !== undefined && s.costUsd > 0) {
    parts.push(`$${s.costUsd.toFixed(4)}`);
  }
  return `<div class="msg-stats">${parts.map((p) => `<span>${escapeHtml(p)}</span>`).join('<span>·</span>')}</div>`;
}

function renderLiveStatusHtml(status?: LiveStatus | null): string {
  if (!status) return '';
  const sec = Math.max(0, (Date.now() - status.startedAt) / 1000).toFixed(1);
  return `
    <div class="live-activity phase-${escapeHtml(status.phase)}">
      <span class="live-pulse"></span>
      ${status.step ? `<span class="live-step">Krok ${status.step}</span>` : ''}
      <span class="live-text">${escapeHtml(status.text)}</span>
      <span class="live-timer" data-live-started="${status.startedAt}">${sec}s</span>
    </div>
  `;
}

function syncLiveTimerLoop() {
  if (appState?.isGenerating && appState.liveStatus) {
    if (!liveTimerInterval) {
      liveTimerInterval = window.setInterval(() => {
        document
          .querySelectorAll<HTMLElement>('.live-timer[data-live-started]')
          .forEach((el) => {
            const st = Number(el.getAttribute('data-live-started'));
            if (st) {
              el.textContent = `${Math.max(0, (Date.now() - st) / 1000).toFixed(1)}s`;
            }
          });
      }, 200);
    }
  } else if (liveTimerInterval) {
    window.clearInterval(liveTimerInterval);
    liveTimerInterval = null;
  }
}

function renderMessage(msg: ChatMessage, isLast: boolean): string {
  const isStreamingThis = Boolean(
    appState?.isGenerating && isLast && msg.role === 'assistant'
  );

  if (msg.role === 'user') {
    const isEditing = editingMessageId === msg.id;
    return `
      <div class="msg user" data-msg-id="${msg.id}">
        <div class="msg-header">
          <span class="msg-role">Ty</span>
          <div class="msg-actions">
            ${
              !isEditing
                ? `<button class="btn ghost" data-action="start-edit" data-id="${msg.id}" title="Edytuj i wyślij ponownie">${IC.edit} Edytuj</button>`
                : ''
            }
          </div>
        </div>
        ${
          msg.attachments && msg.attachments.length > 0
            ? `<div class="att-chips">${msg.attachments
                .map((a) => `<span class="att-chip">${escapeHtml(a.label)}</span>`)
                .join('')}</div>`
            : ''
        }
        ${renderImagesHtml(msg.images)}
        ${
          isEditing
            ? `<div class="inline-edit-box">
                 <textarea id="inline-edit-ta">${escapeHtml(editingMessageDraft)}</textarea>
                 <div style="display:flex;gap:6px;justify-content:flex-end;">
                   <button class="btn" data-action="cancel-edit">Anuluj</button>
                   <button class="btn primary" data-action="confirm-edit" data-id="${msg.id}">Wyślij ponownie</button>
                 </div>
               </div>`
            : `<div class="msg-content">${renderMarkdown(msg.content, msg.id)}</div>`
        }
      </div>
    `;
  }

  return `
    <div class="msg assistant" data-msg-id="${msg.id}">
      <div class="msg-header">
        <span class="msg-role">${escapeHtml(msg.stats?.modelName || 'Blok-Chat')}</span>
        <div class="msg-actions">
          ${
            msg.checkpoint && msg.checkpoint.length > 0 && !appState?.isGenerating
              ? msg.checkpointReverted
                ? `<span style="font-size:11px;color:var(--muted);padding:4px 6px;">Zmiany cofnięte</span>`
                : `<button class="btn ghost" data-action="revert-checkpoint" data-id="${msg.id}" title="Przywróć pliki sprzed tej odpowiedzi (${msg.checkpoint.map((c) => c.relPath).join(', ')})">${IC.undo} Cofnij zmiany (${msg.checkpoint.length})</button>`
              : ''
          }
          ${
            !appState?.isGenerating
              ? `<button class="btn ghost" data-action="regenerate" data-id="${msg.id}" title="Wygeneruj ponownie">${IC.refresh} Regeneruj</button>`
              : ''
          }
        </div>
      </div>
      <div class="thinking-slot">${renderThinkingHtml(msg, openThinkingIds.has(msg.id) || (isStreamingThis && !msg.content), isStreamingThis)}</div>
      <div class="activity-slot">${renderActivityTimelineHtml(msg)}</div>
      <div class="tools-slot">${renderUnlinkedToolsHtml(msg)}</div>
      <div class="images-slot">${renderImagesHtml(msg.images)}</div>
      <div class="msg-content">${renderMarkdown(msg.content, msg.id)}</div>
      ${msg.error ? `<div class="msg-error">${escapeHtml(msg.error)}</div>` : ''}
      ${renderStatsHtml(msg)}
    </div>
  `;
}

function sliderGradient(val: number, min: number, max: number): string {
  const pct = Math.min(100, Math.max(0, ((val - min) / (max - min)) * 100));
  return `background: linear-gradient(to right, #2dd4a7 0%, #2dd4a7 ${pct}%, #333842 ${pct}%, #333842 100%);`;
}

function renderModelsAndSettingsModal(): string {
  if (!appState) return '';
  const { providers, sampling } = appState;

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>Dostawcy, modele i parametry generowania</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <!-- Providers Catalog -->
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <span class="section-label">Twórcy / Dostawcy modeli (live z API)</span>
            <button class="btn" data-action="sync-all-providers">
              <span class="${appState.isSyncingModels ? 'spin' : ''}" style="display:inline-flex">${IC.refresh}</span>
              Odśwież najnowsze modele
            </button>
          </div>

          ${providers
            .map(
              (p) => `
            <div class="card-box">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                <div style="display:flex;align-items:center;gap:10px;">
                  <label class="switch">
                    <input type="checkbox" data-provider-toggle="${p.id}" ${p.enabled ? 'checked' : ''} />
                    <span class="switch-slider"></span>
                  </label>
                  <div>
                    <div style="font-weight:600;font-size:13px;">${escapeHtml(p.name)}</div>
                    <div style="font-size:11px;color:var(--muted);font-family:var(--mono)">
                      ${p.models.length} modeli${p.lastSyncedAt ? ` · zsync. ${new Date(p.lastSyncedAt).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' })}` : ''}
                      ${p.hasApiKey ? ' · klucz zapisany' : p.id === 'local' ? ' · bez klucza' : ' · brak klucza'}
                    </div>
                  </div>
                </div>
                <button class="btn" data-sync-provider="${p.id}">
                  ${IC.refresh} Pobierz modele
                </button>
              </div>
              ${p.syncError ? `<div class="msg-error" style="padding:6px 9px;font-size:11.5px;">${escapeHtml(p.syncError)}</div>` : ''}
              ${
                p.enabled
                  ? `
                <div class="field-grid">
                  <div class="field">
                    <label>Base URL</label>
                    <input data-prov-url="${p.id}" value="${escapeHtml(p.baseUrl)}" />
                  </div>
                  <div class="field">
                    <label>Klucz API ${p.hasApiKey ? '(zapisany — zostaw puste aby zachować)' : p.id === 'local' ? '(opcjonalny)' : ''}</label>
                    <input data-prov-key="${p.id}" type="password" placeholder="${p.hasApiKey ? '••••••••••••' : 'Wklej klucz API'}" />
                  </div>
                </div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                  <div style="display:flex;gap:6px;flex:1;min-width:220px;">
                    <input data-prov-custom-model="${p.id}" placeholder="Opcjonalnie: dodaj własny ID modelu..." style="flex:1;background:var(--surface);color:var(--fg);border:1px solid var(--border);border-radius:6px;padding:5px 8px;font-size:12px;" />
                    <button class="btn" data-add-custom-model="${p.id}">Dodaj ID</button>
                  </div>
                  <button class="btn primary" data-save-provider="${p.id}">Zapisz i zaciągnij</button>
                </div>
              `
                  : ''
              }
            </div>
          `
            )
            .join('')}

          <!-- Sampling Sliders (Local Models Only) -->
          <span class="section-label" style="margin-top:4px;">Parametry generowania — tylko modele lokalne</span>
          <div class="card-box">
            <div style="font-size:11.5px;color:var(--muted);">
              Te suwaki działają wyłącznie dla lokalnego serwera (Qwen / llama.cpp / LM Studio). Płatne API (Anthropic, Google, OpenRouter, OpenAI) działają samoistnie na własnych domyślnych ustawieniach API.
            </div>
            <div class="slider-row">
              <div class="slider-head">
                <span>Temperature</span>
                <span class="slider-val" id="val-temp">${sampling.temperature.toFixed(2)}</span>
              </div>
              <input id="s-temp" type="range" class="mint-slider" min="0" max="2" step="0.05" value="${sampling.temperature}" style="${sliderGradient(sampling.temperature, 0, 2)}" />
              <span class="slider-hint">0 = najbardziej przewidywalne i powtarzalne odpowiedzi</span>
            </div>

            <div class="slider-row">
              <div class="slider-head">
                <span>Top-p</span>
                <span class="slider-val" id="val-topp">${sampling.topP.toFixed(2)}</span>
              </div>
              <input id="s-topp" type="range" class="mint-slider" min="0" max="1" step="0.01" value="${sampling.topP}" style="${sliderGradient(sampling.topP, 0, 1)}" />
            </div>

            <div class="slider-row">
              <div class="slider-head">
                <span>Top-k</span>
                <span class="slider-val" id="val-topk">${sampling.topK}</span>
              </div>
              <input id="s-topk" type="range" class="mint-slider" min="0" max="100" step="1" value="${sampling.topK}" style="${sliderGradient(sampling.topK, 0, 100)}" />
              <span class="slider-hint">0 = wyłączone (dla lokalnych modeli Qwen/llama.cpp typowo 20)</span>
            </div>

            <div class="field-grid" style="margin-top:4px;">
              <div class="field full">
                <label>Max output tokens (puste = MAX, dopóki nie skończy zadania)</label>
                <input id="s-maxout" type="number" min="0" placeholder="Bez limitu (MAX)" value="${sampling.maxOutputTokens ?? ''}" />
              </div>
            </div>

            <div style="display:flex;align-items:center;justify-content:flex-end;gap:10px;padding-top:4px;">
              <button class="btn primary" data-action="save-sampling">Zapisz parametry</button>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn" data-close-modal="true">Zamknij</button>
        </div>
      </div>
    </div>
  `;
}

function renderUsageModal(): string {
  if (!appState) return '';
  const { usage } = appState;
  const rl = usage.claude.apiRateLimit;

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>Zużycie 5h / 7 dni (Claude, Gemini i poszczególne modele)</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <!-- Claude Summary -->
          <div class="card-box">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="display:inline-flex;align-items:center;gap:7px;font-weight:600;">
                <span class="vendor-dot claude"></span> Claude (Anthropic)
              </span>
              <span style="font-size:11.5px;font-family:var(--mono);color:var(--muted)">
                5h: ${formatCompactTokens(usage.claude.window5h.totalTokens)} tok (${usage.claude.window5h.requests} zap., reset ${formatResetCountdown(usage.claude.window5h.nextResetAt)}) · 7d: ${formatCompactTokens(usage.claude.window7d.totalTokens)} tok ($${usage.claude.window7d.costUsd.toFixed(4)})
              </span>
            </div>
            ${
              rl
                ? `<div style="font-size:11.5px;font-family:var(--mono);color:var(--accent-bright);background:var(--accent-dim);padding:6px 9px;border-radius:6px;">
                     Anthropic API Rate-Limit: ${rl.tokensRemaining !== undefined ? `${formatNum(rl.tokensRemaining)} / ${formatNum(rl.tokensLimit || 0)} tok/min` : ''}${rl.requestsRemaining !== undefined ? ` · ${rl.requestsRemaining}/${rl.requestsLimit} req/min` : ''}
                   </div>`
                : ''
            }
            ${
              usage.claude.perModel.length > 0
                ? `<div style="display:flex;flex-direction:column;gap:5px;">
                    ${usage.claude.perModel
                      .map(
                        (m) => `
                      <div class="usage-model-row">
                        <div><strong>${escapeHtml(m.modelName)}</strong></div>
                        <div style="font-family:var(--mono)">5h: ${formatCompactTokens(m.window5h.totalTokens)} tok (${m.window5h.requests})</div>
                        <div style="font-family:var(--mono)">7d: ${formatCompactTokens(m.window7d.totalTokens)} tok ($${m.window7d.costUsd.toFixed(4)})</div>
                      </div>
                    `
                      )
                      .join('')}
                  </div>`
                : ''
            }
          </div>

          <!-- Gemini Summary + Per Model -->
          <div class="card-box">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="display:inline-flex;align-items:center;gap:7px;font-weight:600;">
                <span class="vendor-dot gemini"></span> Gemini (Google) — per model
              </span>
              <span style="font-size:11.5px;font-family:var(--mono);color:var(--muted)">
                5h: ${formatCompactTokens(usage.gemini.window5h.totalTokens)} tok (reset ${formatResetCountdown(usage.gemini.window5h.nextResetAt)}) · 7d: ${formatCompactTokens(usage.gemini.window7d.totalTokens)} tok ($${usage.gemini.window7d.costUsd.toFixed(4)})
              </span>
            </div>
            <div style="display:flex;flex-direction:column;gap:5px;">
              ${usage.gemini.perModel
                .map(
                  (m) => `
                <div class="usage-model-row">
                  <div>
                    <strong>${escapeHtml(m.modelName)}</strong>
                    <div style="font-size:10.5px;color:var(--muted);font-family:var(--mono)">${escapeHtml(m.modelId)}</div>
                  </div>
                  <div style="font-family:var(--mono)">5h: ${formatCompactTokens(m.window5h.totalTokens)} tok (${m.window5h.requests} zap.)</div>
                  <div style="font-family:var(--mono)">7d: ${formatCompactTokens(m.window7d.totalTokens)} tok ($${m.window7d.costUsd.toFixed(4)})</div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>

          <!-- All Models -->
          <div class="card-box">
            <span class="section-label">Wszystkie używane modele (w tym lokalny Qwen)</span>
            <div style="display:flex;flex-direction:column;gap:5px;">
              ${usage.allModels
                .map(
                  (m) => `
                <div class="usage-model-row">
                  <div>
                    <strong>${escapeHtml(m.modelName)}</strong>
                    <div style="font-size:10.5px;color:var(--muted);font-family:var(--mono)">${escapeHtml(m.providerId)}</div>
                  </div>
                  <div style="font-family:var(--mono)">5h: ${formatCompactTokens(m.window5h.totalTokens)} tok (${m.window5h.requests})</div>
                  <div style="font-family:var(--mono)">7d: ${formatCompactTokens(m.window7d.totalTokens)} tok (${m.window7d.requests})</div>
                </div>
              `
                )
                .join('')}
            </div>
          </div>
        </div>
        <div class="modal-footer" style="justify-content:space-between;">
          <div style="display:flex;gap:6px;">
            <button class="btn" data-reset-usage="5h">Wyczyść 5h</button>
            <button class="btn danger" data-reset-usage="all">Wyczyść wszystko</button>
          </div>
          <button class="btn primary" data-close-modal="true">Zamknij</button>
        </div>
      </div>
    </div>
  `;
}

function renderMcpModal(): string {
  if (!appState) return '';
  const serversHtml = appState.mcpConfigs
    .map((cfg) => {
      const st = appState!.mcpStates.find((s) => s.id === cfg.id) || {
        id: cfg.id,
        status: 'disconnected',
        tools: [],
      };
      const enabledCount =
        cfg.enabledTools === null || cfg.enabledTools === undefined
          ? st.tools.length
          : st.tools.filter((t) => cfg.enabledTools!.includes(t.name)).length;
      const tokensSum = st.tools
        .filter(
          (t) =>
            cfg.enabledTools === null ||
            cfg.enabledTools === undefined ||
            cfg.enabledTools.includes(t.name)
        )
        .reduce((a, b) => a + b.estimatedTokens, 0);

      return `
        <div class="card-box">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div style="display:flex;align-items:center;gap:8px;">
              <span class="status-dot ${st.status}"></span>
              <strong>${escapeHtml(cfg.id)}</strong>
              <span style="font-size:11px;color:var(--muted);font-family:var(--mono)">${escapeHtml(cfg.command)} ${escapeHtml(cfg.args.join(' '))}</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <label class="switch">
                <input type="checkbox" data-mcp-toggle="${escapeHtml(cfg.id)}" ${cfg.enabled ? 'checked' : ''} />
                <span class="switch-slider"></span>
              </label>
              <button class="btn" data-mcp-restart="${escapeHtml(cfg.id)}">${IC.refresh} Połącz</button>
              <button class="btn danger" data-mcp-delete="${escapeHtml(cfg.id)}">${IC.trash}</button>
            </div>
          </div>
          ${st.error ? `<div class="msg-error">${escapeHtml(st.error)}</div>` : ''}
          ${
            st.tools.length > 0
              ? `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;font-size:12px;">
              <span style="font-family:var(--mono);color:var(--muted)">Narzędzia: <strong style="color:var(--fg)">${enabledCount}/${st.tools.length}</strong> (~${formatCompactTokens(tokensSum)} tok)</span>
              <div style="display:flex;gap:5px;">
                <button class="code-btn" data-mcp-tools-all="${escapeHtml(cfg.id)}">Wszystkie</button>
                ${
                  cfg.id === 'blender'
                    ? `<button class="code-btn" data-mcp-tools-essential="${escapeHtml(cfg.id)}">Podstawowe (8)</button>`
                    : ''
                }
                <button class="code-btn" data-mcp-tools-none="${escapeHtml(cfg.id)}">Żadne</button>
              </div>
            </div>
            <div class="tool-checklist">
              ${st.tools
                .map((t) => {
                  const checked =
                    cfg.enabledTools === null ||
                    cfg.enabledTools === undefined ||
                    cfg.enabledTools.includes(t.name);
                  return `
                  <label class="tool-check-item" title="${escapeHtml(t.description)}">
                    <input type="checkbox" data-mcp-tool-server="${escapeHtml(cfg.id)}" data-mcp-tool-name="${escapeHtml(t.name)}" ${checked ? 'checked' : ''} />
                    <span>
                      <code>${escapeHtml(t.name)}</code>
                      <small style="display:block;color:var(--muted)">~${t.estimatedTokens} tok</small>
                    </span>
                  </label>
                `;
                })
                .join('')}
            </div>
          `
              : `<div style="font-size:12px;color:var(--muted)">${
                  st.status === 'connecting'
                    ? 'Łączenie z serwerem MCP...'
                    : 'Włącz serwer i kliknij Połącz, aby załadować listę narzędzi.'
                }</div>`
          }
        </div>
      `;
    })
    .join('');

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>Serwery MCP i wybór narzędzi</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <div style="display:flex;gap:8px;align-items:center;justify-content:space-between;flex-wrap:wrap;">
            <span style="font-size:12px;color:var(--muted)">
              Włączaj tylko potrzebne serwery i narzędzia, aby oszczędzać kontekst i czas odpowiedzi.
            </span>
            <button class="btn" data-action="import-cline-mcp">Importuj z Cline</button>
          </div>
          ${serversHtml || '<div style="color:var(--muted);font-size:12.5px;">Brak skonfigurowanych serwerów MCP.</div>'}
          <div class="card-box">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <span class="section-label">Dodaj serwer MCP (stdio)</span>
              <div style="display:flex;gap:5px;">
                <button class="code-btn" data-mcp-template="blender">Szablon: Blender Lab</button>
                <button class="code-btn" data-mcp-template="roblox">Szablon: Roblox Studio</button>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label>ID serwera</label>
                <input id="mcp-new-id" placeholder="np. roblox" />
              </div>
              <div class="field">
                <label>Komenda</label>
                <input id="mcp-new-cmd" placeholder="uv / npx / node" />
              </div>
              <div class="field full">
                <label>Argumenty (po jednym w linii)</label>
                <textarea id="mcp-new-args" rows="3" placeholder="-y&#10;robloxstudio-mcp"></textarea>
              </div>
            </div>
            <div style="display:flex;justify-content:flex-end;">
              <button class="btn primary" data-action="add-mcp-server">Zapisz serwer</button>
            </div>
          </div>
        </div>
        <div class="modal-footer">
          <button class="btn primary" data-close-modal="true">Gotowe</button>
        </div>
      </div>
    </div>
  `;
}

function renderPromptModal(): string {
  if (!appState) return '';
  const promptText =
    appState.activeSession.customSystemPrompt !== undefined
      ? appState.activeSession.customSystemPrompt
      : appState.defaultSystemPrompt;
  const estTok = Math.ceil(promptText.length / 3.6);

  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal">
        <div class="modal-header">
          <span>System Prompt</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <div class="field">
            <label>Treść instrukcji systemowej (~${estTok} tokenów)</label>
            <textarea id="sys-prompt-ta" rows="10">${escapeHtml(promptText)}</textarea>
          </div>
          <label style="display:inline-flex;align-items:center;gap:8px;font-size:12px;color:var(--fg-soft);cursor:pointer;">
            <input type="checkbox" id="toggle-auto-rules" ${appState.autoLoadProjectRules ? 'checked' : ''} />
            Automatycznie dołączaj zasady projektu z <code>.blokrules</code> / <code>BLOK.md</code> / <code>CLAUDE.md</code>
            ${appState.projectRulesFile ? `<span style="color:var(--accent-bright)">(wykryto: ${escapeHtml(appState.projectRulesFile)})</span>` : ''}
          </label>
        </div>
        <div class="modal-footer" style="justify-content:space-between;">
          <button class="btn" data-action="save-prompt-default">Zapisz jako domyślny</button>
          <div style="display:flex;gap:8px;">
            <button class="btn" data-close-modal="true">Anuluj</button>
            <button class="btn primary" data-action="save-prompt-chat">Zastosuj w tym czacie</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderObsidianModal(): string {
  if (!appState) return '';
  const defaultTitle = appState.activeSession.title || 'Notatka z Blok-Chat';
  return `
    <div class="modal-backdrop" data-close-modal="true">
      <div class="modal" style="max-width:580px;">
        <div class="modal-header">
          <span>Zapisz do Obsidiana</span>
          <button class="btn ghost" data-close-modal="true">${IC.x}</button>
        </div>
        <div class="modal-body">
          <div class="field">
            <label>Folder docelowy w vaultcie Obsidiana</label>
            <input id="obs-dir" value="${escapeHtml(appState.obsidianExportDir)}" placeholder="C:\Users\TwojaNazwa\ObsidianVault\Projekty" />
          </div>
          <div class="field">
            <label>Nazwa notatki (bez .md)</label>
            <input id="obs-title" value="${escapeHtml(defaultTitle)}" />
          </div>
          <div class="field">
            <label>Tagi (oddzielone przecinkiem, małe litery bez polskich znaków)</label>
            <input id="obs-tags" value="projekt, notatka, ai" />
          </div>
        </div>
        <div class="modal-footer" style="justify-content:space-between;flex-wrap:wrap;">
          <button class="btn" data-action="obsidian-save-full">Zapisz pełną rozmowę</button>
          <div style="display:flex;gap:8px;">
            <button class="btn" data-close-modal="true">Anuluj</button>
            <button class="btn primary" data-action="obsidian-save-summary">Streść AI i zapisz</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function getAllSessionImages(): ImageAttachment[] {
  if (!appState) return [];
  const all: ImageAttachment[] = [];
  const seen = new Set<string>();
  for (const m of appState.activeSession.messages) {
    for (const img of m.images || []) {
      if (!seen.has(img.id)) {
        seen.add(img.id);
        all.push(img);
      }
    }
    for (const tc of m.toolCalls || []) {
      for (const img of tc.images || []) {
        if (!seen.has(img.id)) {
          seen.add(img.id);
          all.push(img);
        }
      }
    }
  }
  return all;
}

function renderLightboxModal(): string {
  if (!lightboxImage) return '';
  const allImgs = getAllSessionImages();
  const canCompare = allImgs.length >= 2;
  const leftImg =
    allImgs.find((i) => i.id === lightboxCompareLeftId) ||
    allImgs[Math.max(0, allImgs.length - 2)] ||
    lightboxImage;
  const rightImg =
    allImgs.find((i) => i.id === lightboxCompareRightId) ||
    allImgs[allImgs.length - 1] ||
    lightboxImage;

  return `
    <div class="lightbox-backdrop" data-close-lightbox="true">
      <div class="lightbox-toolbar" data-lightbox-keep="true">
        ${
          canCompare
            ? `<button class="btn ${lightboxCompareMode ? 'primary' : ''}" data-action="toggle-lightbox-compare">Porównaj (Przed / Po)</button>`
            : ''
        }
        ${
          canCompare && lightboxCompareMode
            ? `
          <select id="cmp-left-sel" class="perm-select" title="Obraz Przed (lewa strona)">
            ${allImgs.map((img, i) => `<option value="${escapeHtml(img.id)}" ${img.id === leftImg.id ? 'selected' : ''}>Przed #${i + 1}: ${escapeHtml(img.name)}</option>`).join('')}
          </select>
          <select id="cmp-right-sel" class="perm-select" title="Obraz Po (prawa strona)">
            ${allImgs.map((img, i) => `<option value="${escapeHtml(img.id)}" ${img.id === rightImg.id ? 'selected' : ''}>Po #${i + 1}: ${escapeHtml(img.name)}</option>`).join('')}
          </select>
        `
            : `<span style="font-size:12px;font-family:var(--mono);color:var(--fg-soft)">${escapeHtml(lightboxImage.name)}</span>`
        }
        <button class="btn ghost" data-action="close-lightbox-btn">${IC.x}</button>
      </div>

      <div class="lightbox-stage" data-lightbox-keep="true">
        ${
          canCompare && lightboxCompareMode
            ? `
          <div class="compare-wrap">
            <img src="${rightImg.dataUrl}" alt="${escapeHtml(rightImg.name)}" />
            <div class="compare-overlay" id="compare-overlay" style="clip-path: inset(0 ${100 - lightboxSliderPct}% 0 0);">
              <img src="${leftImg.dataUrl}" alt="${escapeHtml(leftImg.name)}" />
            </div>
            <div class="compare-divider" id="compare-divider" style="left:${lightboxSliderPct}%"></div>
            <div class="compare-handle" id="compare-handle" style="left:${lightboxSliderPct}%">↔</div>
            <span class="compare-tag left">Przed</span>
            <span class="compare-tag right">Po</span>
            <input id="compare-range" class="compare-range" type="range" min="0" max="100" value="${lightboxSliderPct}" />
          </div>
        `
            : `<img class="lightbox-single-img" src="${lightboxImage.dataUrl}" alt="${escapeHtml(lightboxImage.name)}" data-action="close-lightbox-btn" />`
        }
      </div>

      <div class="lightbox-caption">
        ${
          canCompare && lightboxCompareMode
            ? `Przeciągnij suwak, aby porównać: ${escapeHtml(leftImg.name)} vs ${escapeHtml(rightImg.name)}`
            : `${escapeHtml(lightboxImage.name)}${lightboxImage.sourcePath ? ` — ${escapeHtml(lightboxImage.sourcePath)}` : ''}`
        }
      </div>
    </div>
  `;
}

function renderGroupedModelOptions(
  providers: StateSnapshot['providers'],
  activeModelKey: string
): string {
  const enabledProviders = providers.filter(
    (p) => p.enabled && p.models.length > 0
  );
  if (enabledProviders.length === 0) {
    return `<option value="">Brak włączonych dostawców — kliknij Ustawienia</option>`;
  }
  return enabledProviders
    .map(
      (p) => `
      <optgroup label="${escapeHtml(p.vendorLabel)} (${p.models.length})">
        ${p.models
          .map(
            (m: CatalogModel) =>
              `<option value="${escapeHtml(m.key)}" ${m.key === activeModelKey ? 'selected' : ''}>${escapeHtml(m.name)}</option>`
          )
          .join('')}
      </optgroup>
    `
    )
    .join('');
}

function render() {
  if (!appState) {
    root.innerHTML = `<div style="padding:28px;color:var(--muted)">Ładowanie Blok-Chat...</div>`;
    return;
  }

  // Preserve scroll & composer focus BEFORE replacing DOM
  const prevFeed = document.getElementById('chat-feed');
  const isSameSession =
    lastRenderedSessionId === appState.activeSession.id;
  const prevScrollTop = prevFeed ? prevFeed.scrollTop : 0;
  const wasNearBottom = prevFeed
    ? prevFeed.scrollHeight - prevFeed.scrollTop - prevFeed.clientHeight < 140
    : true;
  const prevSidebar = document.querySelector('.sidebar-list');
  const prevSidebarScroll = prevSidebar ? prevSidebar.scrollTop : 0;
  const prevComposer =
    document.activeElement?.id === 'composer-input'
      ? (document.activeElement as HTMLTextAreaElement)
      : null;
  const prevSelStart = prevComposer?.selectionStart ?? null;
  const prevSelEnd = prevComposer?.selectionEnd ?? null;

  lastRenderedSessionId = appState.activeSession.id;
  codeBlockStore.clear();

  const { activeSession, providers, availableModels, mcpConfigs, mcpStates, usage } =
    appState;
  const activeModel =
    availableModels.find((m) => m.key === activeSession.modelKey) ||
    availableModels[0];
  const ctxLimit = activeModel?.contextWindow || 131072;

  const connectedMcpCount = mcpStates.filter((s) => s.status === 'connected').length;
  const enabledMcpCount = mcpConfigs.filter((c) => c.enabled).length;
  const anyMcpConnecting = mcpStates.some((s) => s.status === 'connecting');
  const anyMcpError = mcpStates.some((s) => s.status === 'error');
  const mcpDotClass = anyMcpConnecting
    ? 'connecting'
    : connectedMcpCount > 0
      ? 'connected'
      : anyMcpError
        ? 'error'
        : 'disconnected';

  const blenderConnected = mcpStates.some(
    (s) => s.id === 'blender' && s.status === 'connected'
  );

  const ctxPct = Math.min(
    100,
    Math.round((appState.activeContextTokens / Math.max(1, ctxLimit)) * 100)
  );
  const ctxClass = ctxPct >= 80 ? 'danger' : ctxPct >= 55 ? 'warn' : '';
  const totalToolsOverhead =
    appState.mcpToolsTokenOverhead + appState.workspaceToolsTokenOverhead;

  const filteredSessions = appState.sessions.filter(
    (s) =>
      !historyFilter ||
      s.title.toLowerCase().includes(historyFilter.toLowerCase())
  );

  const edInfo = appState.activeEditorInfo;

  root.innerHTML = `
    <div class="layout">
      <!-- History Sidebar -->
      <aside class="sidebar ${sidebarOpen ? '' : 'collapsed'}">
        <div class="sidebar-header">
          <span class="sidebar-title">Historia (${appState.sessions.length})</span>
          <button class="btn primary" data-action="new-session" style="padding:3px 8px;">${IC.plus} Nowy</button>
        </div>
        <div class="sidebar-search">
          <input id="history-search" placeholder="Szukaj rozmów..." value="${escapeHtml(historyFilter)}" />
        </div>
        <div class="sidebar-list">
          ${filteredSessions
            .map(
              (s) => `
              <div class="session-item ${s.id === activeSession.id ? 'active' : ''}" data-select-session="${s.id}">
                <div class="session-meta">
                  <div class="session-title">${escapeHtml(s.title)}</div>
                  <div class="session-sub">${s.messageCount} wiad. · ${new Date(s.updatedAt).toLocaleDateString('pl-PL')}</div>
                </div>
                <div class="session-actions">
                  <button class="btn ghost" data-rename-session="${s.id}" title="Zmień nazwę">${IC.edit}</button>
                  <button class="btn ghost" data-delete-session="${s.id}" title="Usuń">${IC.trash}</button>
                </div>
              </div>
            `
            )
            .join('')}
        </div>
      </aside>

      <!-- Main Column -->
      <div class="main">
        <!-- Top Bar -->
        <header class="topbar">
          <div class="topbar-left">
            <button class="btn ghost" data-action="toggle-sidebar" title="Historia czatów">${IC.sidebar}</button>
            <button class="btn ghost" data-action="new-session" title="Nowa rozmowa">${IC.plus}</button>
            <span class="brand-mark">${appIconUri ? `<img src="${appIconUri}" alt="" style="width:18px;height:18px;border-radius:4px;display:block;" />` : `<span class="brand-dot"></span>`}Blok-Chat${appVersion ? `<span class="brand-ver">v${escapeHtml(appVersion)}</span>` : ''}</span>

            <div class="model-picker-wrap">
              <select class="model-select" id="model-select" title="Wybierz model do kodowania">
                ${renderGroupedModelOptions(providers, activeSession.modelKey)}
              </select>
              <button class="model-sync-btn" data-action="sync-all-providers" title="Pobierz najnowsze modele od aktywnych dostawców">
                <span class="${appState.isSyncingModels ? 'spin' : ''}" style="display:inline-flex">${IC.refresh}</span>
              </button>
            </div>

            <select class="thinking-select level-${appState.sampling.thinkingLevel}" id="thinking-select" title="Poziom myślenia (Thinking / Reasoning)">
              <option value="off" ${appState.sampling.thinkingLevel === 'off' ? 'selected' : ''}>Thinking: Off</option>
              <option value="low" ${appState.sampling.thinkingLevel === 'low' ? 'selected' : ''}>Thinking: Low</option>
              <option value="medium" ${appState.sampling.thinkingLevel === 'medium' ? 'selected' : ''}>Thinking: Medium</option>
              <option value="high" ${appState.sampling.thinkingLevel === 'high' ? 'selected' : ''}>Thinking: High</option>
              <option value="max" ${appState.sampling.thinkingLevel === 'max' ? 'selected' : ''}>Thinking: Max</option>
            </select>
          </div>

          <div class="topbar-right">
            <button class="btn" data-open-modal="mcp" title="Serwery MCP i wybór narzędzi">
              <span class="status-dot ${mcpDotClass}"></span>
              <span>MCP ${connectedMcpCount}/${enabledMcpCount}</span>
            </button>

            ${
              blenderConnected
                ? `<button class="btn" data-action="quick-blender-snap" title="Podgląd okna Blendera (0 tokenów)">${IC.camera} Blender</button>`
                : ''
            }
            <button class="btn ghost" data-open-modal="prompt" title="System Prompt">${IC.fileText}</button>
            <button class="btn ghost" data-action="compact" title="Kompresuj rozmowę (/compact)">${IC.minimize}</button>
            <button class="btn ghost" data-action="export-md" title="Eksportuj do Markdown">${IC.download}</button>
            <button class="btn ghost" data-open-modal="obsidian" title="Zapisz notatkę do Obsidiana">${IC.book}</button>
            <button class="btn" data-open-modal="models" title="Dostawcy, modele, Temperature / Top-p / Top-k">${IC.sliders} Modele</button>
          </div>
        </header>

        <!-- Telemetry & Usage Bar -->
        <div class="telemetry-bar">
          <div class="ctx-group">
            <span>${formatCompactTokens(appState.activeContextTokens)} / ${formatCompactTokens(ctxLimit)} (${ctxPct}%)</span>
            <div class="context-track"><div class="context-fill ${ctxClass}" style="width:${ctxPct}%"></div></div>
            ${
              totalToolsOverhead > 0
                ? `<span>· tools ~${formatCompactTokens(totalToolsOverhead)}</span>`
                : `<span>· 0 tools</span>`
            }
            ${
              appState.projectRulesFile
                ? `<span class="file-link" data-open-file="${escapeHtml(appState.projectRulesFile)}" title="Automatycznie wykryty plik zasad projektu (${appState.autoLoadProjectRules ? 'aktywny' : 'wyłączony'})" style="margin-left:4px;opacity:${appState.autoLoadProjectRules ? '1' : '0.45'}">· ${escapeHtml(appState.projectRulesFile)}</span>`
                : ''
            }
          </div>

          <div class="usage-strip">
            <button class="usage-pill" data-open-modal="usage" title="Kliknij po pełne zużycie 5h / 7d i per model">
              <span class="vendor-dot claude"></span>
              <span>Claude</span>
              <span>5h: <strong>${formatCompactTokens(usage.claude.window5h.totalTokens)}</strong></span>
              <span>·</span>
              <span>7d: <strong>${formatCompactTokens(usage.claude.window7d.totalTokens)}</strong></span>
            </button>
            <button class="usage-pill" data-open-modal="usage" title="Kliknij po rozbicie na każdy model Gemini osobno">
              <span class="vendor-dot gemini"></span>
              <span>Gemini</span>
              <span>5h: <strong>${formatCompactTokens(usage.gemini.window5h.totalTokens)}</strong></span>
              <span>·</span>
              <span>7d: <strong>${formatCompactTokens(usage.gemini.window7d.totalTokens)}</strong></span>
            </button>
          </div>
        </div>

        <!-- Messages -->
        <main class="feed" id="chat-feed">
          <div class="feed-inner">
            ${
              activeSession.messages.length === 0
                ? `
              <div class="empty-state">
                <div class="empty-head">
                  <div class="empty-mark" style="overflow:hidden;padding:0;">${appIconUri ? `<img src="${appIconUri}" alt="Blok-Chat" style="width:28px;height:28px;display:block;" />` : IC.cube}</div>
                  <h1 class="empty-title">Blok-Chat</h1>
                </div>
                <p class="empty-sub">
                  ${activeModel ? escapeHtml(activeModel.name) : 'Wybierz model'} · ${
                    activeModel?.providerId === 'local'
                      ? `Output: ${appState.sampling.maxOutputTokens ? `${formatNum(appState.sampling.maxOutputTokens)} tok` : 'MAX'} · Temp ${appState.sampling.temperature.toFixed(2)} · Top-p ${appState.sampling.topP.toFixed(2)} · Top-k ${appState.sampling.topK}`
                      : 'Tryb API (domyślne ustawienia dostawcy)'
                  }
                </p>
                <div class="empty-shortcuts">
                  <button class="kbd-chip" data-open-modal="models">${IC.sliders} Wybierz dostawców i klucze API</button>
                  <button class="kbd-chip" data-open-modal="mcp">${IC.plug} Konfiguracja MCP (Blender / Roblox)</button>
                  <button class="kbd-chip" data-action="attach-file">${IC.fileText} Dołącz aktywny plik</button>
                  <span class="kbd-chip" style="cursor:default;"><kbd>Ctrl+Shift+K</kbd> wyślij zaznaczenie</span>
                </div>
              </div>
            `
                : activeSession.messages
                    .map((m, idx) =>
                      renderMessage(m, idx === activeSession.messages.length - 1)
                    )
                    .join('')
            }
          </div>
        </main>

        <!-- Composer -->
        <footer class="composer-outer">
          ${
            appState.pendingApproval
              ? `
            <div class="approval-card ${escapeHtml(appState.pendingApproval.risk)}">
              <div class="approval-title">
                <span>${escapeHtml(appState.pendingApproval.title)}</span>
                <span style="font-size:11px;color:var(--muted);font-family:var(--mono)">${escapeHtml(appState.pendingApproval.serverId)}.${escapeHtml(appState.pendingApproval.toolName)}</span>
              </div>
              <pre class="approval-detail">${escapeHtml(appState.pendingApproval.detail)}</pre>
              <div class="approval-actions">
                <button class="btn danger" data-approval-decision="reject" data-approval-id="${escapeHtml(appState.pendingApproval.id)}">Odrzuć</button>
                <button class="btn" data-approval-decision="allow_bypass" data-approval-id="${escapeHtml(appState.pendingApproval.id)}">Zezwól + Bypass</button>
                <button class="btn primary" data-approval-decision="allow" data-approval-id="${escapeHtml(appState.pendingApproval.id)}">${IC.check} Zezwól</button>
              </div>
            </div>
          `
              : ''
          }

          ${
            queuedMessages.length > 0
              ? `
            <div class="queue-bar">
              <div style="font-size:11px;color:var(--muted);font-weight:600;">W kolejce (${queuedMessages.length}) — wyśle się automatycznie po zakończeniu:</div>
              ${queuedMessages
                .map(
                  (q, i) => `
                <div class="queue-item">
                  <span class="queue-text">#${i + 1}: ${escapeHtml(q.text || '(załączniki)')}</span>
                  <button class="btn ghost" data-remove-queue="${q.id}" style="padding:1px 5px;">${IC.x}</button>
                </div>
              `
                )
                .join('')}
            </div>
          `
              : ''
          }

          <div class="composer-wrap-rel">
            ${
              mentionOpen && mentionFiles.length > 0
                ? `
              <div class="mention-popup" id="mention-popup">
                ${mentionFiles
                  .map(
                    (f, idx) => `
                  <div class="mention-item ${idx === mentionIndex ? 'selected' : ''}" data-pick-mention="${escapeHtml(f)}">
                    <span>${escapeHtml(f)}</span>
                    <span style="font-size:10.5px;color:var(--muted)">@załącz</span>
                  </div>
                `
                  )
                  .join('')}
              </div>
            `
                : ''
            }
          <div class="composer-inner" id="composer-dropzone">
            ${
              pendingAttachments.length > 0 || pendingImages.length > 0
                ? `
              <div class="att-chips">
                ${pendingAttachments
                  .map(
                    (a) => `
                  <span class="att-chip">
                    ${escapeHtml(a.label)}
                    <button data-remove-att="${a.id}">×</button>
                  </span>
                `
                  )
                  .join('')}
                ${pendingImages
                  .map(
                    (img) => `
                  <span class="att-chip">
                    ${escapeHtml(img.name)}
                    <button data-remove-img="${img.id}">×</button>
                  </span>
                `
                  )
                  .join('')}
              </div>
            `
                : ''
            }

            <div class="composer-row">
              <textarea
                id="composer-input"
                class="composer-input"
                rows="2"
                placeholder="Wpisz polecenie, @plik aby załączyć plik, wklej zrzut (Ctrl+V) lub /compact..."
              >${escapeHtml(draftText)}</textarea>
              ${
                appState.isGenerating
                  ? `<div style="display:flex;gap:5px;">
                       <button class="btn" id="queue-btn" data-action="send" title="Dodaj wiadomość do kolejki">${IC.plus} Kolejkuj</button>
                       <button class="btn danger" id="stop-btn" data-action="stop">${IC.stop} Stop</button>
                     </div>`
                  : `<button class="btn primary" id="send-btn" data-action="send">${IC.send} Wyślij</button>`
              }
            </div>

            <div class="composer-toolbar">
              <div class="composer-tools-left">
                <button class="chip-btn" data-action="attach-selection" title="Dołącz zaznaczenie z edytora">
                  ${IC.scissors} Zaznaczenie${edInfo?.hasSelection ? ` (${edInfo.selectionLines})` : ''}
                </button>
                <button class="chip-btn" data-action="attach-file" title="Dołącz aktywny plik">
                  ${IC.fileText} ${edInfo?.fileName ? escapeHtml(edInfo.fileName) : 'Plik'}
                </button>
                <button class="chip-btn" data-action="attach-problems" title="Dołącz błędy z Problems">
                  ${IC.alert} Błędy ${edInfo && edInfo.problemCount > 0 ? `<span class="chip-badge">${edInfo.problemCount}</span>` : ''}
                </button>
                <label class="chip-btn" style="cursor:pointer" title="Dodaj obraz (lub Ctrl+V)">
                  ${IC.image} Obraz
                  <input type="file" id="img-file-input" accept="image/*" multiple style="display:none" />
                </label>
              </div>

              <div class="composer-tools-left">
                <button class="chip-btn ${appState.workspaceToolsEnabled ? 'active' : ''}" data-action="toggle-ws-tools" title="Edycja wielu plików i komendy w terminalu">
                  ${IC.terminal} Pliki i Terminal
                </button>
                <select id="perm-select" class="perm-select ${appState.permissionMode}" title="Tryb permisji dla plików, komend i MCP">
                  <option value="ask_all" ${appState.permissionMode === 'ask_all' ? 'selected' : ''}>Pytaj o wszystko</option>
                  <option value="ask_important" ${appState.permissionMode === 'ask_important' ? 'selected' : ''}>Tylko ważne</option>
                  <option value="bypass" ${appState.permissionMode === 'bypass' ? 'selected' : ''}>Bypass (Auto)</option>
                </select>
                ${mcpConfigs
                  .map((cfg) => {
                    const st = mcpStates.find((s) => s.id === cfg.id);
                    return `
                    <button class="chip-btn ${cfg.enabled ? 'active' : ''}" data-quick-mcp="${escapeHtml(cfg.id)}" title="Włącz/wyłącz MCP ${escapeHtml(cfg.id)}">
                      <span class="status-dot ${st?.status || 'disconnected'}"></span>
                      ${escapeHtml(cfg.id)}
                    </button>
                  `;
                  })
                  .join('')}
              </div>
            </div>
          </div>
          </div>
        </footer>
      </div>
    </div>

    ${activeModal === 'mcp' ? renderMcpModal() : ''}
    ${activeModal === 'models' ? renderModelsAndSettingsModal() : ''}
    ${activeModal === 'prompt' ? renderPromptModal() : ''}
    ${activeModal === 'usage' ? renderUsageModal() : ''}
    ${activeModal === 'obsidian' ? renderObsidianModal() : ''}
    ${renderLightboxModal()}
  `;

  bindDynamicListeners();
  renderToastOnly();
  syncLiveTimerLoop();

  // Restore scroll positions cleanly (never jump to top!)
  const newFeed = document.getElementById('chat-feed');
  if (newFeed) {
    if (!isSameSession || wasNearBottom) {
      newFeed.scrollTop = newFeed.scrollHeight;
    } else {
      newFeed.scrollTop = prevScrollTop;
    }
  }
  const newSidebar = document.querySelector('.sidebar-list');
  if (newSidebar) {
    newSidebar.scrollTop = prevSidebarScroll;
  }
  if (prevSelStart !== null && prevSelEnd !== null) {
    const newComposer = document.getElementById(
      'composer-input'
    ) as HTMLTextAreaElement | null;
    if (newComposer) {
      newComposer.focus();
      newComposer.setSelectionRange(prevSelStart, prevSelEnd);
    }
  }
}

function sendCurrentDraft() {
  if (!appState) return;
  const ta = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  const text = (ta ? ta.value : draftText).trim();
  if (!text && pendingImages.length === 0 && pendingAttachments.length === 0) {
    return;
  }
  const imgs = [...pendingImages];
  const atts = [...pendingAttachments];
  draftText = '';
  pendingImages = [];
  pendingAttachments = [];
  mentionOpen = false;
  if (ta) {
    ta.value = '';
    ta.style.height = 'auto';
  }
  if (appState.isGenerating) {
    queuedMessages.push({
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      text,
      images: imgs,
      attachments: atts,
    });
    render();
    showToast('Dodano wiadomość do kolejki.');
    return;
  }
  userManuallyStopped = false;
  vscode.postMessage({
    type: 'sendMessage',
    text,
    images: imgs,
    attachments: atts,
  });
  render();
  forceScrollFeedToBottom();
}

function pickMentionFile(relPath: string) {
  const ta = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  if (ta) {
    const pos = ta.selectionStart ?? ta.value.length;
    const before = ta.value.slice(0, pos);
    const after = ta.value.slice(pos);
    const replaced = before.replace(/@[^\s@]*$/, '');
    draftText = replaced + after;
    ta.value = draftText;
  } else {
    draftText = draftText.replace(/@[^\s@]*$/, '');
  }
  mentionOpen = false;
  mentionFiles = [];
  vscode.postMessage({ type: 'attachWorkspaceFile', path: relPath });
  render();
}

function readFilesAsImages(files: FileList | File[]) {
  for (const file of Array.from(files)) {
    if (!file.type.startsWith('image/')) continue;
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      if (!dataUrl) return;
      pendingImages.push({
        id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: file.name || `screenshot-${new Date().toLocaleTimeString('pl-PL')}.png`,
        mimeType: file.type || 'image/png',
        dataUrl,
      });
      render();
    };
    reader.readAsDataURL(file);
  }
}

function bindSliderLive(
  inputId: string,
  valId: string,
  min: number,
  max: number,
  decimals: number
) {
  const el = document.getElementById(inputId) as HTMLInputElement | null;
  const valEl = document.getElementById(valId);
  if (!el || !valEl) return;
  el.addEventListener('input', () => {
    const v = Number(el.value);
    valEl.textContent = decimals > 0 ? v.toFixed(decimals) : String(Math.round(v));
    const pct = Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100));
    el.style.background = `linear-gradient(to right, #2dd4a7 0%, #2dd4a7 ${pct}%, #333842 ${pct}%, #333842 100%)`;
  });
}

function bindDynamicListeners() {
  const ta = document.getElementById('composer-input') as HTMLTextAreaElement | null;
  if (ta) {
    const autoResize = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(220, Math.max(36, ta.scrollHeight))}px`;
    };
    autoResize();
    ta.addEventListener('input', () => {
      draftText = ta.value;
      autoResize();
      // Detect @file mention before cursor
      const pos = ta.selectionStart ?? ta.value.length;
      const before = ta.value.slice(0, pos);
      const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
      if (match) {
        mentionOpen = true;
        mentionQuery = match[1];
        mentionIndex = 0;
        if (mentionDebounce) window.clearTimeout(mentionDebounce);
        mentionDebounce = window.setTimeout(() => {
          vscode.postMessage({
            type: 'searchWorkspaceFiles',
            query: mentionQuery,
          });
        }, 70);
      } else if (mentionOpen) {
        mentionOpen = false;
        mentionFiles = [];
        document.getElementById('mention-popup')?.remove();
      }
    });
    ta.addEventListener('keydown', (e) => {
      if (mentionOpen && mentionFiles.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          mentionIndex = (mentionIndex + 1) % mentionFiles.length;
          render();
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          mentionIndex = (mentionIndex - 1 + mentionFiles.length) % mentionFiles.length;
          render();
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
          e.preventDefault();
          pickMentionFile(mentionFiles[mentionIndex]);
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          mentionOpen = false;
          mentionFiles = [];
          render();
          return;
        }
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendCurrentDraft();
      }
    });
    ta.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imgFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imgFiles.push(f);
        }
      }
      if (imgFiles.length > 0) {
        e.preventDefault();
        readFilesAsImages(imgFiles);
        showToast(`Wklejono ${imgFiles.length} obraz(y).`);
      }
    });
  }

  const fileInput = document.getElementById('img-file-input') as HTMLInputElement | null;
  fileInput?.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      readFilesAsImages(fileInput.files);
    }
  });

  const dropzone = document.getElementById('composer-dropzone');
  dropzone?.addEventListener('dragover', (e) => e.preventDefault());
  dropzone?.addEventListener('drop', (e) => {
    e.preventDefault();
    if (e.dataTransfer?.files?.length) readFilesAsImages(e.dataTransfer.files);
  });

  const modelSel = document.getElementById('model-select') as HTMLSelectElement | null;
  modelSel?.addEventListener('change', () => {
    if (modelSel.value) {
      vscode.postMessage({ type: 'selectModel', modelKey: modelSel.value });
    }
  });

  const thinkSel = document.getElementById('thinking-select') as HTMLSelectElement | null;
  thinkSel?.addEventListener('change', () => {
    vscode.postMessage({ type: 'setThinkingLevel', level: thinkSel.value });
  });

  const permSel = document.getElementById('perm-select') as HTMLSelectElement | null;
  permSel?.addEventListener('change', () => {
    vscode.postMessage({ type: 'setPermissionMode', mode: permSel.value });
  });

  const histSearch = document.getElementById('history-search') as HTMLInputElement | null;
  histSearch?.addEventListener('input', () => {
    historyFilter = histSearch.value;
    render();
    const again = document.getElementById('history-search') as HTMLInputElement | null;
    if (again) {
      again.focus();
      again.setSelectionRange(again.value.length, again.value.length);
    }
  });

  const inlineEditTa = document.getElementById('inline-edit-ta') as HTMLTextAreaElement | null;
  inlineEditTa?.addEventListener('input', () => {
    editingMessageDraft = inlineEditTa.value;
  });

  document.querySelectorAll('details[data-think-id]').forEach((el) => {
    el.addEventListener('toggle', () => {
      const id = el.getAttribute('data-think-id');
      if (!id) return;
      if ((el as HTMLDetailsElement).open) openThinkingIds.add(id);
      else openThinkingIds.delete(id);
    });
  });

  // Project rules toggle inside System Prompt modal
  const rulesToggle = document.getElementById('toggle-auto-rules') as HTMLInputElement | null;
  rulesToggle?.addEventListener('change', () => {
    vscode.postMessage({
      type: 'toggleAutoLoadRules',
      enabled: rulesToggle.checked,
    });
  });

  // Lightbox Before/After comparison slider & image selectors
  const cmpRange = document.getElementById('compare-range') as HTMLInputElement | null;
  cmpRange?.addEventListener('input', () => {
    lightboxSliderPct = Number(cmpRange.value);
    const ov = document.getElementById('compare-overlay');
    const div = document.getElementById('compare-divider');
    const hnd = document.getElementById('compare-handle');
    if (ov) ov.style.clipPath = `inset(0 ${100 - lightboxSliderPct}% 0 0)`;
    if (div) div.style.left = `${lightboxSliderPct}%`;
    if (hnd) hnd.style.left = `${lightboxSliderPct}%`;
  });
  const cmpLeftSel = document.getElementById('cmp-left-sel') as HTMLSelectElement | null;
  cmpLeftSel?.addEventListener('change', () => {
    lightboxCompareLeftId = cmpLeftSel.value;
    render();
  });
  const cmpRightSel = document.getElementById('cmp-right-sel') as HTMLSelectElement | null;
  cmpRightSel?.addEventListener('change', () => {
    lightboxCompareRightId = cmpRightSel.value;
    render();
  });

  // Live emerald sliders
  bindSliderLive('s-temp', 'val-temp', 0, 2, 2);
  bindSliderLive('s-topp', 'val-topp', 0, 1, 2);
  bindSliderLive('s-topk', 'val-topk', 0, 100, 0);

  // Provider toggles
  document.querySelectorAll('input[data-provider-toggle]').forEach((el) => {
    el.addEventListener('change', () => {
      const id = el.getAttribute('data-provider-toggle') as ProviderVendor;
      const enabled = (el as HTMLInputElement).checked;
      vscode.postMessage({ type: 'toggleProvider', id, enabled });
    });
  });

  // MCP toggles & tool checklists
  document.querySelectorAll('input[data-mcp-toggle]').forEach((el) => {
    el.addEventListener('change', () => {
      const id = el.getAttribute('data-mcp-toggle')!;
      const enabled = (el as HTMLInputElement).checked;
      vscode.postMessage({ type: 'toggleMcpServer', id, enabled });
    });
  });

  document.querySelectorAll('input[data-mcp-tool-server]').forEach((el) => {
    el.addEventListener('change', () => {
      const serverId = el.getAttribute('data-mcp-tool-server')!;
      const checkedBoxes = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          `input[data-mcp-tool-server="${serverId}"]`
        )
      )
        .filter((b) => b.checked)
        .map((b) => b.getAttribute('data-mcp-tool-name')!);
      vscode.postMessage({
        type: 'setMcpEnabledTools',
        id: serverId,
        enabledTools: checkedBoxes,
      });
    });
  });
}

document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;

  if (target.classList.contains('lightbox-backdrop')) {
    lightboxImage = null;
    lightboxCompareMode = false;
    render();
    return;
  }

  // Clickable workspace file path (in prose, tool cards, or rules pill)
  const fileLink = target.closest<HTMLElement>('[data-open-file]');
  if (fileLink) {
    e.preventDefault();
    e.stopPropagation();
    const fp = fileLink.getAttribute('data-open-file')!;
    const ln = fileLink.getAttribute('data-open-line');
    vscode.postMessage({
      type: 'openFile',
      path: fp,
      line: ln ? Number(ln) : undefined,
    });
    return;
  }

  // Pick @file mention item
  const mentionPick = target.closest<HTMLElement>('[data-pick-mention]');
  if (mentionPick) {
    pickMentionFile(mentionPick.getAttribute('data-pick-mention')!);
    return;
  }

  // Remove queued message
  const remQueue = target.closest<HTMLElement>('[data-remove-queue]');
  if (remQueue) {
    const qid = remQueue.getAttribute('data-remove-queue');
    queuedMessages = queuedMessages.filter((q) => q.id !== qid);
    render();
    return;
  }

  const imgCard = target.closest<HTMLElement>('[data-lightbox-id]');
  if (imgCard && appState) {
    const imgId = imgCard.getAttribute('data-lightbox-id');
    const allImages: ImageAttachment[] = [...pendingImages];
    for (const m of appState.activeSession.messages) {
      if (m.images) allImages.push(...m.images);
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          if (tc.images) allImages.push(...tc.images);
        }
      }
    }
    const found = allImages.find((i) => i.id === imgId);
    if (found) {
      lightboxImage = found;
      render();
      return;
    }
  }

  if (
    target.classList.contains('modal-backdrop') ||
    target.closest('button[data-close-modal]')
  ) {
    activeModal = null;
    render();
    return;
  }

  const openModalBtn = target.closest<HTMLElement>('[data-open-modal]');
  if (openModalBtn) {
    activeModal = openModalBtn.getAttribute('data-open-modal') as any;
    render();
    return;
  }

  // Code block actions
  const codeBtn = target.closest<HTMLElement>('[data-code-action]');
  if (codeBtn) {
    const action = codeBtn.getAttribute('data-code-action');
    const key = codeBtn.getAttribute('data-code-key')!;
    const entry = codeBlockStore.get(key);
    if (!entry) return;
    if (action === 'copy') {
      navigator.clipboard.writeText(entry.code);
      codeBtn.textContent = 'Skopiowano';
      setTimeout(() => (codeBtn.textContent = 'Kopiuj'), 1300);
    } else if (action === 'insert') {
      vscode.postMessage({ type: 'insertCode', code: entry.code });
    } else if (action === 'diff') {
      vscode.postMessage({ type: 'diffCode', code: entry.code, language: entry.lang });
    } else if (action === 'newfile') {
      vscode.postMessage({ type: 'newFileFromCode', code: entry.code, language: entry.lang });
    }
    return;
  }

  // Approval buttons
  const apprBtn = target.closest<HTMLElement>('[data-approval-decision]');
  if (apprBtn) {
    vscode.postMessage({
      type: 'approvalDecision',
      approvalId: apprBtn.getAttribute('data-approval-id'),
      decision: apprBtn.getAttribute('data-approval-decision'),
    });
    return;
  }

  // Provider config save / sync / custom model
  const saveProv = target.closest<HTMLElement>('[data-save-provider]');
  if (saveProv) {
    const id = saveProv.getAttribute('data-save-provider') as ProviderVendor;
    const urlEl = document.querySelector<HTMLInputElement>(`input[data-prov-url="${id}"]`);
    const keyEl = document.querySelector<HTMLInputElement>(`input[data-prov-key="${id}"]`);
    vscode.postMessage({
      type: 'saveProviderConfig',
      id,
      baseUrl: urlEl?.value.trim() || '',
      apiKey: keyEl?.value ? keyEl.value : '__KEEP__',
    });
    return;
  }

  const syncProv = target.closest<HTMLElement>('[data-sync-provider]');
  if (syncProv) {
    vscode.postMessage({
      type: 'syncProvider',
      id: syncProv.getAttribute('data-sync-provider'),
    });
    return;
  }

  const addCustom = target.closest<HTMLElement>('[data-add-custom-model]');
  if (addCustom) {
    const id = addCustom.getAttribute('data-add-custom-model') as ProviderVendor;
    const inp = document.querySelector<HTMLInputElement>(`input[data-prov-custom-model="${id}"]`);
    const modelId = inp?.value.trim() || '';
    if (!modelId) {
      showToast('Wpisz ID modelu.', 'warn');
      return;
    }
    vscode.postMessage({ type: 'addCustomModel', providerId: id, modelId });
    return;
  }

  // Quick MCP toggle chip
  const quickMcp = target.closest<HTMLElement>('[data-quick-mcp]');
  if (quickMcp && appState) {
    const id = quickMcp.getAttribute('data-quick-mcp')!;
    const cfg = appState.mcpConfigs.find((c) => c.id === id);
    if (cfg) {
      vscode.postMessage({ type: 'toggleMcpServer', id, enabled: !cfg.enabled });
    }
    return;
  }

  const remAtt = target.closest<HTMLElement>('[data-remove-att]');
  if (remAtt) {
    const id = remAtt.getAttribute('data-remove-att');
    pendingAttachments = pendingAttachments.filter((a) => a.id !== id);
    render();
    return;
  }

  const remImg = target.closest<HTMLElement>('[data-remove-img]');
  if (remImg) {
    const id = remImg.getAttribute('data-remove-img');
    pendingImages = pendingImages.filter((i) => i.id !== id);
    render();
    return;
  }

  const delSess = target.closest<HTMLElement>('[data-delete-session]');
  if (delSess) {
    e.stopPropagation();
    vscode.postMessage({ type: 'deleteSession', id: delSess.getAttribute('data-delete-session') });
    return;
  }

  const renSess = target.closest<HTMLElement>('[data-rename-session]');
  if (renSess && appState) {
    e.stopPropagation();
    const id = renSess.getAttribute('data-rename-session')!;
    const cur = appState.sessions.find((s) => s.id === id);
    const title = window.prompt('Nowa nazwa rozmowy:', cur?.title || '');
    if (title !== null && title.trim()) {
      vscode.postMessage({ type: 'renameSession', id, title: title.trim() });
    }
    return;
  }

  const selSess = target.closest<HTMLElement>('[data-select-session]');
  if (selSess) {
    vscode.postMessage({ type: 'selectSession', id: selSess.getAttribute('data-select-session') });
    return;
  }

  // MCP modal buttons
  const mcpRestart = target.closest<HTMLElement>('[data-mcp-restart]');
  if (mcpRestart) {
    vscode.postMessage({ type: 'restartMcpServer', id: mcpRestart.getAttribute('data-mcp-restart') });
    return;
  }
  const mcpDel = target.closest<HTMLElement>('[data-mcp-delete]');
  if (mcpDel) {
    vscode.postMessage({ type: 'deleteMcpServer', id: mcpDel.getAttribute('data-mcp-delete') });
    return;
  }
  const mcpAll = target.closest<HTMLElement>('[data-mcp-tools-all]');
  if (mcpAll) {
    vscode.postMessage({ type: 'setMcpEnabledTools', id: mcpAll.getAttribute('data-mcp-tools-all'), enabledTools: null });
    return;
  }
  const mcpNone = target.closest<HTMLElement>('[data-mcp-tools-none]');
  if (mcpNone) {
    vscode.postMessage({ type: 'setMcpEnabledTools', id: mcpNone.getAttribute('data-mcp-tools-none'), enabledTools: [] });
    return;
  }
  const mcpEss = target.closest<HTMLElement>('[data-mcp-tools-essential]');
  if (mcpEss) {
    vscode.postMessage({ type: 'applyBlenderEssentialPreset', id: mcpEss.getAttribute('data-mcp-tools-essential') });
    return;
  }
  const mcpTpl = target.closest<HTMLElement>('[data-mcp-template]');
  if (mcpTpl) {
    const kind = mcpTpl.getAttribute('data-mcp-template');
    const idEl = document.getElementById('mcp-new-id') as HTMLInputElement;
    const cmdEl = document.getElementById('mcp-new-cmd') as HTMLInputElement;
    const argsEl = document.getElementById('mcp-new-args') as HTMLTextAreaElement;
    if (kind === 'blender') {
      idEl.value = 'blender';
      cmdEl.value = 'uv';
      argsEl.value = '--directory\nC:\\path\\to\\blender_mcp\\mcp\nrun\nblender-mcp';
    } else if (kind === 'roblox') {
      idEl.value = 'roblox';
      cmdEl.value = 'npx';
      argsEl.value = '-y\nrobloxstudio-mcp';
    }
    return;
  }

  const resetUsageBtn = target.closest<HTMLElement>('[data-reset-usage]');
  if (resetUsageBtn) {
    vscode.postMessage({ type: 'resetUsage', scope: resetUsageBtn.getAttribute('data-reset-usage') });
    return;
  }

  const actionBtn = target.closest<HTMLElement>('[data-action]');
  if (!actionBtn) return;
  const action = actionBtn.getAttribute('data-action');

  switch (action) {
    case 'toggle-ws-tools':
      if (appState) {
        vscode.postMessage({ type: 'toggleWorkspaceTools', enabled: !appState.workspaceToolsEnabled });
      }
      break;
    case 'toggle-sidebar':
      sidebarOpen = !sidebarOpen;
      if (sidebarOpen) {
        vscode.postMessage({ type: 'refreshHistory' });
      }
      render();
      break;
    case 'new-session':
      vscode.postMessage({ type: 'newSession' });
      break;
    case 'send':
      sendCurrentDraft();
      break;
    case 'stop':
      userManuallyStopped = true;
      vscode.postMessage({ type: 'stopGeneration' });
      break;
    case 'revert-checkpoint':
      vscode.postMessage({
        type: 'revertCheckpoint',
        messageId: actionBtn.getAttribute('data-id')!,
      });
      break;
    case 'toggle-lightbox-compare':
      lightboxCompareMode = !lightboxCompareMode;
      render();
      break;
    case 'close-lightbox-btn':
      lightboxImage = null;
      lightboxCompareMode = false;
      render();
      break;
    case 'obsidian-save-full':
    case 'obsidian-save-summary': {
      const folder = (document.getElementById('obs-dir') as HTMLInputElement).value.trim();
      const title = (document.getElementById('obs-title') as HTMLInputElement).value.trim();
      const tags = (document.getElementById('obs-tags') as HTMLInputElement).value.trim();
      activeModal = null;
      render();
      vscode.postMessage({
        type: 'saveToObsidian',
        folder,
        title,
        tags,
        mode: action === 'obsidian-save-summary' ? 'summary' : 'full',
      });
      break;
    }
    case 'sync-all-providers':
      vscode.postMessage({ type: 'syncAllProviders' });
      break;
    case 'attach-selection':
      vscode.postMessage({ type: 'attachSelection' });
      break;
    case 'attach-file':
      vscode.postMessage({ type: 'attachActiveFile' });
      break;
    case 'attach-problems':
      vscode.postMessage({ type: 'attachProblems' });
      break;
    case 'compact':
      vscode.postMessage({ type: 'compactSession' });
      break;
    case 'export-md':
      vscode.postMessage({ type: 'exportMarkdown' });
      break;
    case 'quick-blender-snap':
      vscode.postMessage({ type: 'quickBlenderSnapshot' });
      break;
    case 'start-edit': {
      const id = actionBtn.getAttribute('data-id')!;
      const msg = appState?.activeSession.messages.find((m) => m.id === id);
      if (msg) {
        editingMessageId = id;
        editingMessageDraft = msg.content;
        render();
      }
      break;
    }
    case 'cancel-edit':
      editingMessageId = null;
      render();
      break;
    case 'confirm-edit': {
      const id = actionBtn.getAttribute('data-id')!;
      const text = editingMessageDraft;
      editingMessageId = null;
      vscode.postMessage({ type: 'editAndResend', messageId: id, newText: text });
      render();
      break;
    }
    case 'regenerate':
      vscode.postMessage({ type: 'regenerate', messageId: actionBtn.getAttribute('data-id')! });
      break;
    case 'import-cline-mcp':
      vscode.postMessage({ type: 'importClineMcp' });
      break;
    case 'add-mcp-server': {
      const id = (document.getElementById('mcp-new-id') as HTMLInputElement).value.trim();
      const command = (document.getElementById('mcp-new-cmd') as HTMLInputElement).value.trim();
      const args = (document.getElementById('mcp-new-args') as HTMLTextAreaElement).value
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!id || !command) {
        showToast('Podaj ID serwera i komendę.', 'warn');
        return;
      }
      const cfg: McpServerConfig = {
        id,
        command,
        args,
        enabled: true,
        enabledTools: null,
        timeoutSeconds: 180,
      };
      vscode.postMessage({ type: 'saveMcpServer', config: cfg });
      showToast(`Zapisano serwer MCP "${id}".`);
      break;
    }
    case 'save-sampling': {
      const maxOutRaw = (document.getElementById('s-maxout') as HTMLInputElement).value.trim();
      const sampling: Partial<SamplingSettings> = {
        temperature: Number((document.getElementById('s-temp') as HTMLInputElement).value),
        topP: Number((document.getElementById('s-topp') as HTMLInputElement).value),
        topK: Number((document.getElementById('s-topk') as HTMLInputElement).value),
        maxOutputTokens: maxOutRaw ? Math.max(1, Number(maxOutRaw)) : null,
      };
      vscode.postMessage({ type: 'saveSampling', sampling });
      showToast('Zapisano parametry dla modeli lokalnych.');
      break;
    }
    case 'save-prompt-chat': {
      const prompt = (document.getElementById('sys-prompt-ta') as HTMLTextAreaElement).value;
      vscode.postMessage({ type: 'setCustomSystemPrompt', prompt });
      activeModal = null;
      render();
      showToast('Zaktualizowano System Prompt dla tej rozmowy.');
      break;
    }
    case 'save-prompt-default': {
      const prompt = (document.getElementById('sys-prompt-ta') as HTMLTextAreaElement).value;
      vscode.postMessage({ type: 'setDefaultSystemPrompt', prompt });
      activeModal = null;
      render();
      showToast('Zapisano domyślny System Prompt.');
      break;
    }
  }
});

  // Global capture listener for <details> toggles (works across both full render and live stream patches!)
document.addEventListener(
  'toggle',
  (e) => {
    const el = e.target as HTMLDetailsElement | null;
    if (!el || el.tagName !== 'DETAILS') return;
    const thinkId = el.getAttribute('data-think-id');
    if (thinkId) {
      if (el.open) openThinkingIds.add(thinkId);
      else openThinkingIds.delete(thinkId);
      return;
    }
    const toolId = el.getAttribute('data-tool-id');
    if (toolId) {
      if (el.open) openToolIds.add(toolId);
      else openToolIds.delete(toolId);
    }
  },
  true
);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (lightboxImage) {
      lightboxImage = null;
      render();
    } else if (activeModal) {
      activeModal = null;
      render();
    }
  }
});

window.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg) return;

  switch (msg.type) {
    case 'state': {
      const wasGenerating = Boolean(appState?.isGenerating);
      const prevLen = appState?.activeSession.messages.length ?? 0;
      appState = msg.state;
      render();
      if ((appState?.activeSession.messages.length ?? 0) > prevLen) {
        forceScrollFeedToBottom();
      }
      // Auto-dequeue next queued message as soon as generation finishes cleanly
      if (
        wasGenerating &&
        !appState?.isGenerating &&
        !userManuallyStopped &&
        queuedMessages.length > 0
      ) {
        const next = queuedMessages.shift()!;
        vscode.postMessage({
          type: 'sendMessage',
          text: next.text,
          images: next.images,
          attachments: next.attachments,
        });
        render();
      }
      break;
    }
    case 'mentionResults': {
      if (mentionOpen && msg.query === mentionQuery) {
        mentionFiles = Array.isArray(msg.files) ? msg.files : [];
        mentionIndex = 0;
        render();
      }
      break;
    }
    case 'editorInfo': {
      if (appState) {
        appState.activeEditorInfo = msg.activeEditorInfo;
        const activeEl = document.activeElement;
        const isTyping =
          activeEl &&
          (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT');
        if (!activeModal && !editingMessageId && !isTyping) {
          render();
        }
      }
      break;
    }
    case 'streamDelta': {
      if (!appState) return;
      const target = appState.activeSession.messages.find(
        (m) => m.id === msg.messageId
      );
      if (!target) return;
      if (msg.thinkingDelta) {
        target.thinking = (target.thinking || '') + msg.thinkingDelta;
      }
      if (msg.textDelta) {
        target.content = (target.content || '') + msg.textDelta;
      }
      scheduleStreamPatch(msg.messageId);
      break;
    }
    case 'toolUpdate': {
      if (!appState) return;
      const target = appState.activeSession.messages.find(
        (m) => m.id === msg.messageId
      );
      if (!target) return;
      target.toolCalls = msg.toolCalls;
      target.images = msg.images;
      scheduleStreamPatch(msg.messageId);
      break;
    }
    case 'activityUpdate': {
      if (!appState) return;
      appState.liveStatus = msg.liveStatus || null;
      const target = appState.activeSession.messages.find(
        (m) => m.id === msg.messageId
      );
      if (target) {
        target.activityLog = msg.activityLog;
        target.toolCalls = msg.toolCalls;
        target.images = msg.images;
        scheduleStreamPatch(msg.messageId);
      }
      syncLiveTimerLoop();
      break;
    }
    case 'addAttachment': {
      if (msg.attachment) {
        pendingAttachments.push(msg.attachment);
        render();
        document.getElementById('composer-input')?.focus();
      }
      break;
    }
    case 'toast': {
      showToast(msg.text || '', msg.level || 'info');
      break;
    }
  }
});

vscode.postMessage({ type: 'ready' });
