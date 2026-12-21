import type {
  ActivityStep,
  ChatMessage,
  ContextAttachment,
  ImageAttachment,
  LiveStatus,
  McpServerConfig,
  ProviderVendor,
  SamplingSettings,
  StateSnapshot,
  SttLanguage,
  SttModelSize,
  SttSettings,
  SttStatus,
  ToolCallRecord,
} from '../types';
import {
  cssAttrEscape,
  escapeHtml,
  formatCompactTokens,
  formatNum,
  formatSttTimer,
  IC,
} from './icons';
import {
  codeBlockStore,
  renderMarkdown,
  sanitizeImageSrc,
} from './markdown';
import {
  getAllSessionImages,
  renderChatPromptPopover,
  renderGroupedModelOptions,
  renderLightboxModal,
  renderMcpModal,
  renderModelsAndSettingsModal,
  renderObsidianModal,
  renderPromptModal,
  renderUsageModal,
} from './modals';

declare function acquireVsCodeApi(): {
  postMessage: (msg: any) => void;
  getState: () => any;
  setState: (state: any) => void;
};

const vscode = acquireVsCodeApi();

let appState: StateSnapshot | null = null;
let sidebarOpen = false;
let historyFilter = '';
let pendingImages: ImageAttachment[] = [];
let pendingAttachments: ContextAttachment[] = [];
let draftText = '';
let editingMessageId: string | null = null;
let editingMessageDraft = '';
let editingCompactionId: string | null = null;
let editingCompactionDraft = '';
let activeModal: null | 'mcp' | 'models' | 'prompt' | 'usage' | 'obsidian' = null;
let chatPromptPopoverOpen = false;
let chatPromptDraft = '';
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
  sessionId: string;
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
let openCompactIds = new Set<string>();
let openArchiveIds = new Set<string>();
let streamRenderScheduled = false;
type StreamSlot = 'thinking' | 'activity' | 'images' | 'content';
const dirtyStreamSlots = new Map<string, Set<StreamSlot>>();
let lastRenderedSessionId: string | null = null;
const MAX_UPLOAD_IMAGE_BYTES = 15 * 1024 * 1024;

const root = document.getElementById('app')!;
const appIconUri = root.getAttribute('data-icon-uri') || '';
const appVersion = root.getAttribute('data-version') || '';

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

function markStreamSlotsDirty(messageId: string, ...slots: StreamSlot[]) {
  let set = dirtyStreamSlots.get(messageId);
  if (!set) {
    set = new Set<StreamSlot>();
    dirtyStreamSlots.set(messageId, set);
  }
  for (const s of slots) set.add(s);
}

function scheduleStreamPatch(messageId: string, ...slots: StreamSlot[]) {
  if (slots.length > 0) {
    markStreamSlotsDirty(messageId, ...slots);
  } else {
    markStreamSlotsDirty(messageId, 'thinking', 'activity', 'images', 'content');
  }
  if (streamRenderScheduled) return;
  streamRenderScheduled = true;
  requestAnimationFrame(() => {
    streamRenderScheduled = false;
    if (!appState) return;

    const pendingBatch = Array.from(dirtyStreamSlots.entries());
    dirtyStreamSlots.clear();

    for (const [msgId, dirty] of pendingBatch) {
      const msg = appState.activeSession.messages.find((m) => m.id === msgId);
      if (!msg) continue;

      const msgEl = document.querySelector(
        `[data-msg-id="${cssAttrEscape(msgId)}"]`
      );
      if (!msgEl) {
        render();
        forceScrollFeedToBottom();
        return;
      }

      if (dirty.has('thinking')) {
        const thinkContainer = msgEl.querySelector('.thinking-slot');
        if (thinkContainer) {
          if (msg.thinking) {
            const wasOpen = openThinkingIds.has(msgId) || !msg.content;
            thinkContainer.innerHTML = renderThinkingHtml(msg, wasOpen, true);
            const bodyEl = thinkContainer.querySelector('.thinking-body');
            if (bodyEl) bodyEl.scrollTop = bodyEl.scrollHeight;
          } else {
            thinkContainer.innerHTML = '';
          }
        }
      }

      if (dirty.has('activity')) {
        const activityContainer = msgEl.querySelector('.activity-slot');
        if (activityContainer) {
          const savedToolScrolls = new Map<string, number>();
          activityContainer
            .querySelectorAll<HTMLElement>('details[data-tool-id]')
            .forEach((el) => {
              const id = el.getAttribute('data-tool-id');
              const body = el.querySelector<HTMLElement>('.tool-body');
              if (id && body) savedToolScrolls.set(id, body.scrollTop);
            });
          activityContainer.innerHTML = renderActivityTimelineHtml(msg);
          activityContainer
            .querySelectorAll<HTMLElement>('details[data-tool-id]')
            .forEach((el) => {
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
          toolsContainer
            .querySelectorAll<HTMLElement>('details[data-tool-id]')
            .forEach((el) => {
              const id = el.getAttribute('data-tool-id');
              const body = el.querySelector<HTMLElement>('.tool-body');
              if (id && body) savedToolScrolls.set(id, body.scrollTop);
            });
          toolsContainer.innerHTML = renderUnlinkedToolsHtml(msg);
          toolsContainer
            .querySelectorAll<HTMLElement>('details[data-tool-id]')
            .forEach((el) => {
              const id = el.getAttribute('data-tool-id');
              const body = el.querySelector<HTMLElement>('.tool-body');
              if (id && body && savedToolScrolls.has(id)) {
                body.scrollTop = savedToolScrolls.get(id)!;
              }
            });
        }
      }

      if (dirty.has('images')) {
        const imgContainer = msgEl.querySelector('.images-slot');
        if (imgContainer) {
          imgContainer.innerHTML = renderImagesHtml(msg.images);
        }
      }

      if (dirty.has('content')) {
        const contentEl = msgEl.querySelector('.msg-content');
        if (contentEl) {
          contentEl.innerHTML = renderMarkdown(msg.content, msg.id);
        }
      }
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
    <details class="thinking-box" data-think-id="${escapeHtml(msg.id)}" ${isOpen ? 'open' : ''}>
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

function findPreviousSessionImageId(targetImgId: string): string | null {
  const all = getAllSessionImages(appState);
  const idx = all.findIndex((img) => img.id === targetImgId);
  return idx > 0 ? all[idx - 1].id : null;
}

function renderImagesHtml(images?: ImageAttachment[]): string {
  if (!images || images.length === 0) return '';
  return `<div class="image-gallery">${images
    .map((img) => {
      const safeSrc = sanitizeImageSrc(img.dataUrl);
      if (!safeSrc) return '';
      const prevId = findPreviousSessionImageId(img.id);
      return `
      <div class="image-card" data-lightbox-id="${escapeHtml(img.id)}">
        ${
          prevId
            ? `<button type="button" class="image-compare-pill" data-compare-prev="${escapeHtml(prevId)}" data-compare-curr="${escapeHtml(img.id)}" title="Porównaj ten render z poprzednim (suwak Przed / Po)">↔ Przed / Po</button>`
            : ''
        }
        <img src="${safeSrc}" alt="${escapeHtml(img.name)}" />
        <div class="image-caption">${escapeHtml(img.name)}</div>
      </div>
    `;
    })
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

function renderSttControlHtml(stt?: SttStatus): string {
  const st = stt?.state || 'idle';
  if (st === 'recording') {
    const started = stt?.startedAt || Date.now();
    return `
      <div class="stt-pill recording">
        <button class="stt-stop-btn" data-action="toggle-voice" title="Kliknij, aby zakończyć nagrywanie i transkrybować (Ctrl+Shift+M)">
          <span class="stt-rec-dot"></span>
          <span class="stt-timer" data-stt-started="${started}">${formatSttTimer(started)}</span>
          <span>Stop</span>
        </button>
        <button class="stt-cancel-btn" data-action="cancel-voice" title="Anuluj nagrywanie">${IC.x}</button>
      </div>
    `;
  }
  if (st === 'transcribing') {
    const started = stt?.startedAt || Date.now();
    return `
      <div class="stt-pill transcribing" title="${escapeHtml(stt?.message || 'Transkrypcja na CPU (0 MB VRAM)...')}">
        <span class="live-pulse"></span>
        <span class="stt-label">Transkrybuję...</span>
        <span class="stt-timer" data-stt-started="${started}">${formatSttTimer(started)}</span>
        <button class="stt-cancel-btn" data-action="cancel-voice" title="Anuluj i zamknij proces">${IC.x}</button>
      </div>
    `;
  }
  return `<button class="btn mic-btn" data-action="toggle-voice" title="Mowa na tekst (Ctrl+Shift+M) — lokalny faster-whisper (CPU, 0 MB VRAM)">${IC.mic}</button>`;
}

function syncLiveTimerLoop() {
  const needsLive = Boolean(appState?.isGenerating && appState.liveStatus);
  const needsStt = Boolean(appState?.sttStatus && appState.sttStatus.state !== 'idle');
  if (needsLive || needsStt) {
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
        document
          .querySelectorAll<HTMLElement>('.stt-timer[data-stt-started]')
          .forEach((el) => {
            const st = Number(el.getAttribute('data-stt-started'));
            if (st) {
              el.textContent = formatSttTimer(st);
            }
          });
      }, 200);
    }
  } else if (liveTimerInterval) {
    window.clearInterval(liveTimerInterval);
    liveTimerInterval = null;
  }
}

function renderCompactionCard(msg: ChatMessage, isArchived = false): string {
  const meta = msg.compactionMeta;
  const isEditing = !isArchived && editingCompactionId === msg.id;
  const savedPct =
    meta && meta.beforeTokens > 0
      ? Math.max(0, Math.round((1 - meta.afterTokens / meta.beforeTokens) * 100))
      : null;
  const filesTitle =
    meta?.touchedFiles && meta.touchedFiles.length > 0
      ? meta.touchedFiles.join('\n')
      : '';
  const safeId = escapeHtml(msg.id);

  return `
    <div class="compact-card" data-msg-id="${safeId}">
      <div class="compact-card-head">
        <div class="compact-card-meta">
          <span class="compact-badge">${IC.minimize} Pamięć sesji</span>
          ${
            meta
              ? `<span>${formatCompactTokens(meta.beforeTokens)} → ${formatCompactTokens(meta.afterTokens)} tok${savedPct !== null ? ` (-${savedPct}%)` : ''}</span>`
              : ''
          }
          ${
            meta && meta.keptRecentMessagesCount > 0
              ? `<span class="compact-pill">Zachowano ${meta.keptRecentMessagesCount} ost. wiad.</span>`
              : ''
          }
          ${
            meta && meta.touchedFiles.length > 0
              ? `<span class="compact-pill" title="${escapeHtml(filesTitle)}">${meta.touchedFiles.length} plików</span>`
              : ''
          }
        </div>
        ${
          !isArchived && !isEditing && !appState?.isGenerating
            ? `<button class="btn ghost" data-action="start-edit-compact" data-id="${safeId}" title="Podejrzyj lub edytuj pamięć przekazywaną modelowi">${IC.edit} Edytuj pamięć</button>`
            : ''
        }
      </div>
      ${
        meta?.focusInstruction
          ? `<div class="compact-focus-line">Priorytet kompresji: ${escapeHtml(meta.focusInstruction)}</div>`
          : ''
      }
      ${
        isEditing
          ? `<div style="display:flex;flex-direction:column;gap:8px;">
               <textarea id="compact-edit-ta" class="compact-edit-ta">${escapeHtml(editingCompactionDraft)}</textarea>
               <div style="display:flex;justify-content:flex-end;gap:6px;">
                 <button class="btn" data-action="cancel-edit-compact">Anuluj</button>
                 <button class="btn primary" data-action="save-edit-compact" data-id="${safeId}">Zapisz pamięć</button>
               </div>
             </div>`
          : `<details class="compact-details" data-compact-id="${safeId}" ${openCompactIds.has(msg.id) ? 'open' : ''}>
               <summary>Podgląd skompresowanego handoveru (kliknij, aby rozwinąć)</summary>
               <div class="compact-details-body">
                 <div class="msg-content">${renderMarkdown(msg.content, msg.id)}</div>
                 ${renderStatsHtml(msg)}
               </div>
             </details>`
      }
    </div>
  `;
}

function renderMessage(
  msg: ChatMessage,
  isLast: boolean,
  isArchived = false
): string {
  if (msg.isCompactionSummary) {
    return renderCompactionCard(msg, isArchived);
  }
  const isStreamingThis = Boolean(
    !isArchived && appState?.isGenerating && isLast && msg.role === 'assistant'
  );
  const safeId = escapeHtml(msg.id);

  if (msg.role === 'user') {
    const isEditing = !isArchived && editingMessageId === msg.id;
    return `
      <div class="msg user" data-msg-id="${safeId}">
        <div class="msg-header">
          <span class="msg-role">Ty</span>
          <div class="msg-actions">
            ${
              !isArchived && !isEditing
                ? `<button class="btn ghost" data-action="start-edit" data-id="${safeId}" title="Edytuj i wyślij ponownie">${IC.edit} Edytuj</button>`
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
                   <button class="btn primary" data-action="confirm-edit" data-id="${safeId}">Wyślij ponownie</button>
                 </div>
               </div>`
            : `<div class="msg-content">${renderMarkdown(msg.content, msg.id)}</div>`
        }
      </div>
    `;
  }

  return `
    <div class="msg assistant" data-msg-id="${safeId}">
      <div class="msg-header">
        <span class="msg-role">${escapeHtml(msg.stats?.modelName || 'Blok-Chat')}</span>
        <div class="msg-actions">
          ${
            !isArchived &&
            msg.checkpoint &&
            msg.checkpoint.length > 0 &&
            !appState?.isGenerating
              ? msg.checkpointReverted
                ? `<span style="font-size:11px;color:var(--muted);padding:4px 6px;">Zmiany cofnięte</span>`
                : `<button class="btn ghost" data-action="revert-checkpoint" data-id="${safeId}" title="Przywróć pliki sprzed tej odpowiedzi (${escapeHtml(msg.checkpoint.map((c) => c.relPath).join(', '))})">${IC.undo} Cofnij zmiany (${msg.checkpoint.length})</button>`
              : ''
          }
          ${
            !isArchived && !appState?.isGenerating
              ? `<button class="btn ghost" data-action="regenerate" data-id="${safeId}" title="Wygeneruj ponownie">${IC.refresh} Regeneruj</button>`
              : ''
          }
        </div>
      </div>
      <div class="thinking-slot">${renderThinkingHtml(msg, openThinkingIds.has(msg.id) || (isStreamingThis && !msg.content), isStreamingThis)}</div>
      <div class="activity-slot">${renderActivityTimelineHtml(msg)}</div>
      <div class="tools-slot">${renderUnlinkedToolsHtml(msg)}</div>
      <div class="images-slot">${renderImagesHtml(msg.images)}</div>
      <div class="msg-content">${renderMarkdown(msg.content, msg.id)}</div>
      ${
        !isArchived && msg.reachedMaxSteps && !appState?.isGenerating
          ? `<div class="max-steps-bar">
               <span>Osiągnięto limit ${msg.reachedMaxSteps} kroków narzędzi — model zatrzymał się przed końcem zadania.</span>
               <button class="btn primary" data-action="continue-max-steps" data-id="${safeId}">Kontynuuj zadanie</button>
             </div>`
          : ''
      }
      ${msg.error ? `<div class="msg-error">${escapeHtml(msg.error)}</div>` : ''}
      ${renderStatsHtml(msg)}
    </div>
  `;
}

interface ModalFormSnapshot {
  modalKind: string;
  valuesByKey: Map<string, string>;
  checksByKey: Map<string, boolean>;
  focusedKey: string | null;
  selStart: number | null;
  selEnd: number | null;
}

function getModalFieldKey(el: HTMLElement): string | null {
  if (el.id) return `id:${el.id}`;
  for (const attr of [
    'data-prov-url',
    'data-prov-key',
    'data-prov-custom-model',
  ]) {
    const val = el.getAttribute(attr);
    if (val) return `${attr}:${val}`;
  }
  return null;
}

function captureOpenModalDrafts(): ModalFormSnapshot | null {
  if (!activeModal) return null;
  const modalEl = document.querySelector('.modal');
  if (!modalEl) return null;

  const valuesByKey = new Map<string, string>();
  const checksByKey = new Map<string, boolean>();
  let focusedKey: string | null = null;
  let selStart: number | null = null;
  let selEnd: number | null = null;
  const activeEl = document.activeElement as HTMLElement | null;

  modalEl
    .querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >('input, textarea, select')
    .forEach((field) => {
      const key = getModalFieldKey(field);
      if (!key) return;
      if (field instanceof HTMLInputElement && field.type === 'checkbox') {
        checksByKey.set(key, field.checked);
      } else {
        valuesByKey.set(key, field.value);
      }
      if (activeEl === field) {
        focusedKey = key;
        if (
          (field instanceof HTMLInputElement ||
            field instanceof HTMLTextAreaElement) &&
          field.type !== 'range' &&
          field.type !== 'checkbox' &&
          field.type !== 'number'
        ) {
          try {
            selStart = field.selectionStart;
            selEnd = field.selectionEnd;
          } catch {
            // ignore unsupported input types
          }
        }
      }
    });

  return {
    modalKind: activeModal,
    valuesByKey,
    checksByKey,
    focusedKey,
    selStart,
    selEnd,
  };
}

function restoreOpenModalDrafts(snap: ModalFormSnapshot | null) {
  if (!snap || activeModal !== snap.modalKind) return;
  const modalEl = document.querySelector('.modal');
  if (!modalEl) return;

  modalEl
    .querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >('input, textarea, select')
    .forEach((field) => {
      const key = getModalFieldKey(field);
      if (!key) return;
      if (field instanceof HTMLInputElement && field.type === 'checkbox') {
        if (snap.checksByKey.has(key)) {
          field.checked = snap.checksByKey.get(key)!;
        }
      } else if (snap.valuesByKey.has(key)) {
        const savedVal = snap.valuesByKey.get(key)!;
        if (field.value !== savedVal) {
          field.value = savedVal;
          if (field instanceof HTMLInputElement && field.type === 'range') {
            field.dispatchEvent(new Event('input'));
          }
        }
      }

      if (snap.focusedKey === key) {
        field.focus();
        if (
          snap.selStart !== null &&
          snap.selEnd !== null &&
          (field instanceof HTMLInputElement ||
            field instanceof HTMLTextAreaElement)
        ) {
          try {
            field.setSelectionRange(snap.selStart, snap.selEnd);
          } catch {
            // ignore
          }
        }
      }
    });
}

function patchEditorInfoChipsDom() {
  const edInfo = appState?.activeEditorInfo;
  const selBtn = document.getElementById('chip-attach-selection');
  if (selBtn) {
    selBtn.innerHTML = `${IC.scissors} Zaznaczenie${edInfo?.hasSelection ? ` (${escapeHtml(String(edInfo.selectionLines || ''))})` : ''}`;
  }
  const fileBtn = document.getElementById('chip-attach-file');
  if (fileBtn) {
    fileBtn.innerHTML = `${IC.fileText} ${edInfo?.fileName ? escapeHtml(edInfo.fileName) : 'Plik'}`;
  }
  const probBtn = document.getElementById('chip-attach-problems');
  if (probBtn) {
    probBtn.innerHTML = `${IC.alert} Błędy ${edInfo && edInfo.problemCount > 0 ? `<span class="chip-badge">${edInfo.problemCount}</span>` : ''}`;
  }
}

function render() {
  if (!appState) {
    root.innerHTML = `<div style="padding:28px;color:var(--muted)">Ładowanie Blok-Chat...</div>`;
    return;
  }

  // Preserve scroll, composer focus & any in-progress modal form inputs BEFORE replacing DOM
  const modalDraftSnap = captureOpenModalDrafts();
  const prevFeed = document.getElementById('chat-feed');
  const isSameSession = lastRenderedSessionId === appState.activeSession.id;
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

  const {
    activeSession,
    providers,
    availableModels,
    mcpConfigs,
    mcpStates,
    usage,
  } = appState;
  const activeModel =
    availableModels.find((m) => m.key === activeSession.modelKey) ||
    availableModels[0];
  const ctxLimit = activeModel?.contextWindow || 131072;

  const connectedMcpCount = mcpStates.filter(
    (s) => s.status === 'connected'
  ).length;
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
              <div class="session-item ${s.id === activeSession.id ? 'active' : ''}" data-select-session="${escapeHtml(s.id)}">
                <div class="session-meta">
                  <div class="session-title">${escapeHtml(s.title)}</div>
                  <div class="session-sub">${s.messageCount} wiad. · ${new Date(s.updatedAt).toLocaleDateString('pl-PL')}</div>
                </div>
                <div class="session-actions">
                  <button class="btn ghost" data-rename-session="${escapeHtml(s.id)}" title="Zmień nazwę">${IC.edit}</button>
                  <button class="btn ghost" data-delete-session="${escapeHtml(s.id)}" title="Usuń">${IC.trash}</button>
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
            <button class="btn ghost" data-open-modal="prompt" title="Globalny System Prompt">${IC.fileText}</button>
            <button class="btn ghost" data-action="compact" title="Kompresuj rozmowę (/compact lub /compact wskazówka)">${IC.minimize}</button>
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
                : (() => {
                    let lastCompactIdx = -1;
                    for (let i = activeSession.messages.length - 1; i >= 0; i--) {
                      if (activeSession.messages[i].isCompactionSummary) {
                        lastCompactIdx = i;
                        break;
                      }
                    }
                    const parts: string[] = [];
                    if (lastCompactIdx > 0) {
                      const archived = activeSession.messages.slice(0, lastCompactIdx);
                      parts.push(`
                        <details class="compact-archive" data-archive-id="${escapeHtml(activeSession.id)}" ${openArchiveIds.has(activeSession.id) ? 'open' : ''}>
                          <summary>
                            <span>Archiwum sprzed kompresji · ${archived.length} wiad. (kliknij, aby rozwinąć / skopiować)</span>
                            <span style="font-family:var(--mono);font-size:11px;">nie wysyłane do modelu</span>
                          </summary>
                          <div class="compact-archive-body">
                            ${archived.map((m) => renderMessage(m, false, true)).join('')}
                          </div>
                        </details>
                        <div class="compact-divider">Powyżej skompresowane (nie wysyłane do modelu)</div>
                      `);
                    }
                    const activeStart = lastCompactIdx >= 0 ? lastCompactIdx : 0;
                    for (let i = activeStart; i < activeSession.messages.length; i++) {
                      parts.push(
                        renderMessage(
                          activeSession.messages[i],
                          i === activeSession.messages.length - 1,
                          false
                        )
                      );
                    }
                    if (
                      appState.isGenerating &&
                      appState.liveStatus?.messageId === 'compacting'
                    ) {
                      parts.push(renderLiveStatusHtml(appState.liveStatus));
                    }
                    return parts.join('');
                  })()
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

          ${(() => {
            const sessionQueue = queuedMessages.filter(
              (q) => q.sessionId === activeSession.id
            );
            return sessionQueue.length > 0
              ? `
            <div class="queue-bar">
              <div style="font-size:11px;color:var(--muted);font-weight:600;">W kolejce (${sessionQueue.length}) — wyśle się automatycznie po zakończeniu:</div>
              ${sessionQueue
                .map(
                  (q, i) => `
                <div class="queue-item">
                  <span class="queue-text">#${i + 1}: ${escapeHtml(q.text || '(załączniki)')}</span>
                  <button class="btn ghost" data-remove-queue="${escapeHtml(q.id)}" style="padding:1px 5px;">${IC.x}</button>
                </div>
              `
                )
                .join('')}
            </div>
          `
              : '';
          })()}

          <div class="composer-wrap-rel">
            ${renderChatPromptPopover(appState, chatPromptPopoverOpen, chatPromptDraft)}
            ${
              mentionOpen && mentionFiles.length > 0
                ? `
              <div class="mention-popup" id="mention-popup">
                ${mentionFiles
                  .map((f, idx) => {
                    const badge =
                      f === 'git-diff'
                        ? 'git status + diff'
                        : f.endsWith('/')
                          ? '@folder'
                          : '@plik';
                    return `
                  <div class="mention-item ${idx === mentionIndex ? 'selected' : ''}" data-pick-mention="${escapeHtml(f)}">
                    <span>${escapeHtml(f)}</span>
                    <span style="font-size:10.5px;color:var(--muted)">${badge}</span>
                  </div>
                `;
                  })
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
                    <button data-remove-att="${escapeHtml(a.id)}">×</button>
                  </span>
                `
                  )
                  .join('')}
                ${pendingImages
                  .map(
                    (img) => `
                  <span class="att-chip">
                    ${escapeHtml(img.name)}
                    <button data-remove-img="${escapeHtml(img.id)}">×</button>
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
                placeholder="Wpisz polecenie, @plik, @folder/, @git-diff, Ctrl+V obraz, Ctrl+Shift+M głos lub /compact..."
              >${escapeHtml(draftText)}</textarea>
              <div class="composer-actions">
                <span id="stt-slot" class="stt-slot">${renderSttControlHtml(appState.sttStatus)}</span>
                ${
                  appState.isGenerating
                    ? `<button class="btn" id="queue-btn" data-action="send" title="Dodaj wiadomość do kolejki">${IC.plus} Kolejkuj</button>
                       <button class="btn danger" id="stop-btn" data-action="stop">${IC.stop} Stop</button>`
                    : `<button class="btn primary" id="send-btn" data-action="send">${IC.send} Wyślij</button>`
                }
              </div>
            </div>

            <div class="composer-toolbar">
              <div class="composer-tools-left">
                <button class="chip-btn" id="chip-attach-selection" data-action="attach-selection" title="Dołącz zaznaczenie z edytora">
                  ${IC.scissors} Zaznaczenie${edInfo?.hasSelection ? ` (${edInfo.selectionLines})` : ''}
                </button>
                <button class="chip-btn" id="chip-attach-file" data-action="attach-file" title="Dołącz aktywny plik">
                  ${IC.fileText} ${edInfo?.fileName ? escapeHtml(edInfo.fileName) : 'Plik'}
                </button>
                <button class="chip-btn" id="chip-attach-problems" data-action="attach-problems" title="Dołącz błędy z Problems">
                  ${IC.alert} Błędy ${edInfo && edInfo.problemCount > 0 ? `<span class="chip-badge">${edInfo.problemCount}</span>` : ''}
                </button>
                <label class="chip-btn" style="cursor:pointer" title="Dodaj obraz (lub Ctrl+V)">
                  ${IC.image} Obraz
                  <input type="file" id="img-file-input" accept="image/*" multiple style="display:none" />
                </label>
              </div>

              <div class="composer-tools-left">
                <button class="chip-btn ${activeSession.customSystemPrompt ? 'active' : ''}" data-action="toggle-chat-prompt" title="${activeSession.customSystemPrompt ? 'Aktywny własny System Prompt dla tego czatu' : 'Ustaw osobny System Prompt tylko dla tej rozmowy (globalny bez zmian)'}">
                  ${IC.fileText} Prompt czatu
                </button>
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

    ${activeModal === 'mcp' ? renderMcpModal(appState) : ''}
    ${activeModal === 'models' ? renderModelsAndSettingsModal(appState) : ''}
    ${activeModal === 'prompt' ? renderPromptModal(appState) : ''}
    ${activeModal === 'usage' ? renderUsageModal(appState) : ''}
    ${activeModal === 'obsidian' ? renderObsidianModal(appState) : ''}
    ${renderLightboxModal(appState, {
      image: lightboxImage,
      compareMode: lightboxCompareMode,
      compareLeftId: lightboxCompareLeftId,
      compareRightId: lightboxCompareRightId,
      sliderPct: lightboxSliderPct,
    })}
  `;

  bindDynamicListeners();
  restoreOpenModalDrafts(modalDraftSnap);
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
      sessionId: appState.activeSession.id,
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
    if (file.size > MAX_UPLOAD_IMAGE_BYTES) {
      showToast(
        `Pominięto obraz "${file.name || 'plik'}" — przekracza limit 15 MB.`,
        'warn'
      );
      continue;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      if (!dataUrl) return;
      pendingImages.push({
        id: `paste-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name:
          file.name ||
          `screenshot-${new Date().toLocaleTimeString('pl-PL')}.png`,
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
    valEl.textContent =
      decimals > 0 ? v.toFixed(decimals) : String(Math.round(v));
    const pct = Math.min(100, Math.max(0, ((v - min) / (max - min)) * 100));
    el.style.background = `linear-gradient(to right, #2dd4a7 0%, #2dd4a7 ${pct}%, var(--slider-track, #333842) ${pct}%, var(--slider-track, #333842) 100%)`;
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
          mentionIndex =
            (mentionIndex - 1 + mentionFiles.length) % mentionFiles.length;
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
      fileInput.value = '';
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

  const compactEditTa = document.getElementById('compact-edit-ta') as HTMLTextAreaElement | null;
  compactEditTa?.addEventListener('input', () => {
    editingCompactionDraft = compactEditTa.value;
  });

  const chatPromptTa = document.getElementById('chat-prompt-ta') as HTMLTextAreaElement | null;
  chatPromptTa?.addEventListener('input', () => {
    chatPromptDraft = chatPromptTa.value;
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
          `input[data-mcp-tool-server="${cssAttrEscape(serverId)}"]`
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

  const insideMarkdown = Boolean(target.closest('.msg-content'));

  if (target.classList.contains('lightbox-backdrop') && !insideMarkdown) {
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

  // Code block actions (allowed inside .msg-content)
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
      vscode.postMessage({
        type: 'diffCode',
        code: entry.code,
        language: entry.lang,
      });
    } else if (action === 'newfile') {
      vscode.postMessage({
        type: 'newFileFromCode',
        code: entry.code,
        language: entry.lang,
      });
    }
    return;
  }

  // Defense-in-depth: never dispatch UI/approval/session data-* actions originating from rendered Markdown
  if (insideMarkdown) {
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

  const cmpPill = target.closest<HTMLElement>('[data-compare-curr]');
  if (cmpPill && appState) {
    e.stopPropagation();
    const prevId = cmpPill.getAttribute('data-compare-prev');
    const currId = cmpPill.getAttribute('data-compare-curr');
    const allImgs = getAllSessionImages(appState);
    const currImg =
      allImgs.find((i) => i.id === currId) ||
      allImgs[allImgs.length - 1] ||
      null;
    if (currImg) {
      lightboxImage = currImg;
      lightboxCompareMode = true;
      lightboxCompareLeftId = prevId;
      lightboxCompareRightId = currImg.id;
      lightboxSliderPct = 50;
      render();
      return;
    }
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

  // Provider config save / clear key / sync / custom model
  const clearKeyBtn = target.closest<HTMLElement>('[data-clear-provider-key]');
  if (clearKeyBtn) {
    const id = clearKeyBtn.getAttribute(
      'data-clear-provider-key'
    ) as ProviderVendor;
    const keyEl = document.querySelector<HTMLInputElement>(
      `input[data-prov-key="${cssAttrEscape(id)}"]`
    );
    if (keyEl) keyEl.value = '';
    vscode.postMessage({ type: 'clearProviderApiKey', id });
    return;
  }

  const saveProv = target.closest<HTMLElement>('[data-save-provider]');
  if (saveProv) {
    const id = saveProv.getAttribute('data-save-provider') as ProviderVendor;
    const urlEl = document.querySelector<HTMLInputElement>(
      `input[data-prov-url="${cssAttrEscape(id)}"]`
    );
    const keyEl = document.querySelector<HTMLInputElement>(
      `input[data-prov-key="${cssAttrEscape(id)}"]`
    );
    const typedKey = keyEl?.value ? keyEl.value : '__KEEP__';
    if (keyEl) keyEl.value = '';
    vscode.postMessage({
      type: 'saveProviderConfig',
      id,
      baseUrl: urlEl?.value.trim() || '',
      apiKey: typedKey,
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
    const id = addCustom.getAttribute(
      'data-add-custom-model'
    ) as ProviderVendor;
    const inp = document.querySelector<HTMLInputElement>(
      `input[data-prov-custom-model="${cssAttrEscape(id)}"]`
    );
    const modelId = inp?.value.trim() || '';
    if (!modelId) {
      showToast('Wpisz ID modelu.', 'warn');
      return;
    }
    if (inp) inp.value = '';
    vscode.postMessage({ type: 'addCustomModel', providerId: id, modelId });
    return;
  }

  // Quick MCP toggle chip
  const quickMcp = target.closest<HTMLElement>('[data-quick-mcp]');
  if (quickMcp && appState) {
    const id = quickMcp.getAttribute('data-quick-mcp')!;
    const cfg = appState.mcpConfigs.find((c) => c.id === id);
    if (cfg) {
      vscode.postMessage({
        type: 'toggleMcpServer',
        id,
        enabled: !cfg.enabled,
      });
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
    vscode.postMessage({
      type: 'deleteSession',
      id: delSess.getAttribute('data-delete-session'),
    });
    return;
  }

  const renSess = target.closest<HTMLElement>('[data-rename-session]');
  if (renSess && appState) {
    e.stopPropagation();
    const id = renSess.getAttribute('data-rename-session')!;
    vscode.postMessage({ type: 'promptRenameSession', id });
    return;
  }

  const selSess = target.closest<HTMLElement>('[data-select-session]');
  if (selSess) {
    vscode.postMessage({
      type: 'selectSession',
      id: selSess.getAttribute('data-select-session'),
    });
    return;
  }

  // MCP modal buttons
  const mcpRestart = target.closest<HTMLElement>('[data-mcp-restart]');
  if (mcpRestart) {
    vscode.postMessage({
      type: 'restartMcpServer',
      id: mcpRestart.getAttribute('data-mcp-restart'),
    });
    return;
  }
  const mcpDel = target.closest<HTMLElement>('[data-mcp-delete]');
  if (mcpDel) {
    vscode.postMessage({
      type: 'deleteMcpServer',
      id: mcpDel.getAttribute('data-mcp-delete'),
    });
    return;
  }
  const mcpAll = target.closest<HTMLElement>('[data-mcp-tools-all]');
  if (mcpAll) {
    vscode.postMessage({
      type: 'setMcpEnabledTools',
      id: mcpAll.getAttribute('data-mcp-tools-all'),
      enabledTools: null,
    });
    return;
  }
  const mcpNone = target.closest<HTMLElement>('[data-mcp-tools-none]');
  if (mcpNone) {
    vscode.postMessage({
      type: 'setMcpEnabledTools',
      id: mcpNone.getAttribute('data-mcp-tools-none'),
      enabledTools: [],
    });
    return;
  }
  const mcpEss = target.closest<HTMLElement>('[data-mcp-tools-essential]');
  if (mcpEss) {
    vscode.postMessage({
      type: 'applyBlenderEssentialPreset',
      id: mcpEss.getAttribute('data-mcp-tools-essential'),
    });
    return;
  }
  const mcpApplyPreset = target.closest<HTMLElement>('[data-mcp-apply-preset]');
  if (mcpApplyPreset) {
    vscode.postMessage({
      type: 'applyMcpPreset',
      id: mcpApplyPreset.getAttribute('data-mcp-server'),
      presetId: mcpApplyPreset.getAttribute('data-mcp-apply-preset'),
    });
    return;
  }
  const mcpSavePreset = target.closest<HTMLElement>('[data-mcp-save-preset]');
  if (mcpSavePreset) {
    vscode.postMessage({
      type: 'promptSaveMcpPreset',
      id: mcpSavePreset.getAttribute('data-mcp-save-preset'),
    });
    return;
  }
  const mcpDelPreset = target.closest<HTMLElement>('[data-mcp-delete-preset]');
  if (mcpDelPreset) {
    vscode.postMessage({
      type: 'deleteMcpPreset',
      id: mcpDelPreset.getAttribute('data-mcp-server'),
      presetId: mcpDelPreset.getAttribute('data-mcp-delete-preset'),
    });
    return;
  }
  const mcpTpl = target.closest<HTMLElement>('[data-mcp-template]');
  if (mcpTpl) {
    const kind = mcpTpl.getAttribute('data-mcp-template');
    const idEl = document.getElementById('mcp-new-id') as HTMLInputElement;
    const cmdEl = document.getElementById('mcp-new-cmd') as HTMLInputElement;
    const argsEl = document.getElementById(
      'mcp-new-args'
    ) as HTMLTextAreaElement;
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
    vscode.postMessage({
      type: 'resetUsage',
      scope: resetUsageBtn.getAttribute('data-reset-usage'),
    });
    return;
  }

  const actionBtn = target.closest<HTMLElement>('[data-action]');
  if (!actionBtn) return;
  const action = actionBtn.getAttribute('data-action');

  switch (action) {
    case 'toggle-chat-prompt':
      chatPromptPopoverOpen = !chatPromptPopoverOpen;
      if (chatPromptPopoverOpen && appState) {
        chatPromptDraft = appState.activeSession.customSystemPrompt || '';
      }
      render();
      if (chatPromptPopoverOpen) {
        document.getElementById('chat-prompt-ta')?.focus();
      }
      break;
    case 'close-chat-prompt':
      chatPromptPopoverOpen = false;
      render();
      break;
    case 'save-chat-prompt': {
      const val =
        (document.getElementById('chat-prompt-ta') as HTMLTextAreaElement)
          ?.value ?? chatPromptDraft;
      chatPromptPopoverOpen = false;
      vscode.postMessage({ type: 'setCustomSystemPrompt', prompt: val });
      render();
      showToast(
        val.trim()
          ? 'Zapisano osobny prompt dla tego czatu.'
          : 'Przywrócono globalny System Prompt.'
      );
      break;
    }
    case 'clear-chat-prompt':
      chatPromptPopoverOpen = false;
      chatPromptDraft = '';
      vscode.postMessage({ type: 'setCustomSystemPrompt', clear: true });
      render();
      showToast('Ten czat korzysta teraz z globalnego System Promptu.');
      break;
    case 'continue-max-steps':
      vscode.postMessage({
        type: 'continueAfterMaxSteps',
        messageId: actionBtn.getAttribute('data-id')!,
      });
      break;
    case 'toggle-ws-tools':
      if (appState) {
        vscode.postMessage({
          type: 'toggleWorkspaceTools',
          enabled: !appState.workspaceToolsEnabled,
        });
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
      const folder = (
        document.getElementById('obs-dir') as HTMLInputElement
      ).value.trim();
      const title = (
        document.getElementById('obs-title') as HTMLInputElement
      ).value.trim();
      const tags = (
        document.getElementById('obs-tags') as HTMLInputElement
      ).value.trim();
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
      vscode.postMessage({
        type: 'editAndResend',
        messageId: id,
        newText: text,
      });
      render();
      break;
    }
    case 'start-edit-compact': {
      const id = actionBtn.getAttribute('data-id')!;
      const msg = appState?.activeSession.messages.find((m) => m.id === id);
      if (msg) {
        editingCompactionId = id;
        editingCompactionDraft = msg.content;
        render();
        document.getElementById('compact-edit-ta')?.focus();
      }
      break;
    }
    case 'cancel-edit-compact':
      editingCompactionId = null;
      render();
      break;
    case 'save-edit-compact': {
      const id = actionBtn.getAttribute('data-id')!;
      const content =
        (document.getElementById('compact-edit-ta') as HTMLTextAreaElement)
          ?.value ?? editingCompactionDraft;
      editingCompactionId = null;
      vscode.postMessage({
        type: 'updateCompactionSummary',
        messageId: id,
        content,
      });
      render();
      showToast('Zaktualizowano pamięć sesji.');
      break;
    }
    case 'regenerate':
      vscode.postMessage({
        type: 'regenerate',
        messageId: actionBtn.getAttribute('data-id')!,
      });
      break;
    case 'import-cline-mcp':
      vscode.postMessage({ type: 'importClineMcp' });
      break;
    case 'add-mcp-server': {
      const id = (
        document.getElementById('mcp-new-id') as HTMLInputElement
      ).value.trim();
      const command = (
        document.getElementById('mcp-new-cmd') as HTMLInputElement
      ).value.trim();
      const args = (
        document.getElementById('mcp-new-args') as HTMLTextAreaElement
      ).value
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
      const maxOutRaw = (
        document.getElementById('s-maxout') as HTMLInputElement
      ).value.trim();
      const sampling: Partial<SamplingSettings> = {
        temperature: Number(
          (document.getElementById('s-temp') as HTMLInputElement).value
        ),
        topP: Number(
          (document.getElementById('s-topp') as HTMLInputElement).value
        ),
        topK: Number(
          (document.getElementById('s-topk') as HTMLInputElement).value
        ),
        maxOutputTokens: maxOutRaw ? Math.max(1, Number(maxOutRaw)) : null,
      };
      vscode.postMessage({ type: 'saveSampling', sampling });
      showToast('Zapisano parametry dla modeli lokalnych.');
      break;
    }
    case 'save-stt': {
      const model = ((
        document.getElementById('stt-model') as HTMLSelectElement
      )?.value || 'small') as SttModelSize;
      const language = ((
        document.getElementById('stt-lang') as HTMLSelectElement
      )?.value || 'pl') as SttLanguage;
      const autoSend = Boolean(
        (document.getElementById('stt-autosend') as HTMLInputElement)?.checked
      );
      const settings: Partial<SttSettings> = { model, language, autoSend };
      vscode.postMessage({ type: 'saveSttSettings', settings });
      showToast(
        `Zapisano STT: faster-whisper ${model} (${language.toUpperCase()}).`
      );
      break;
    }
    case 'toggle-voice':
      vscode.postMessage({ type: 'toggleVoice' });
      break;
    case 'cancel-voice':
      vscode.postMessage({ type: 'cancelVoice' });
      break;
    case 'save-prompt-default': {
      const prompt = (
        document.getElementById('sys-prompt-ta') as HTMLTextAreaElement
      ).value;
      vscode.postMessage({ type: 'setDefaultSystemPrompt', prompt });
      activeModal = null;
      render();
      showToast('Zapisano globalny System Prompt.');
      break;
    }
  }
});

// Single global capture listener for <details> toggles (works across both full render and live stream patches!)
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
      return;
    }
    const compactId = el.getAttribute('data-compact-id');
    if (compactId) {
      if (el.open) openCompactIds.add(compactId);
      else openCompactIds.delete(compactId);
      return;
    }
    const archiveId = el.getAttribute('data-archive-id');
    if (archiveId) {
      if (el.open) openArchiveIds.add(archiveId);
      else openArchiveIds.delete(archiveId);
    }
  },
  true
);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (lightboxImage) {
      lightboxImage = null;
      lightboxCompareMode = false;
      render();
    } else if (chatPromptPopoverOpen) {
      chatPromptPopoverOpen = false;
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
      const prevSessionId = appState?.activeSession.id ?? null;
      const prevLen = appState?.activeSession.messages.length ?? 0;
      appState = msg.state;
      render();
      if (
        appState?.activeSession.id === prevSessionId &&
        (appState?.activeSession.messages.length ?? 0) > prevLen
      ) {
        forceScrollFeedToBottom();
      }
      // Auto-dequeue next queued message ONLY for the session in which it was queued
      if (
        wasGenerating &&
        !appState?.isGenerating &&
        !userManuallyStopped &&
        appState?.activeSession.id === prevSessionId
      ) {
        const nextIdx = queuedMessages.findIndex(
          (q) => q.sessionId === appState!.activeSession.id
        );
        if (nextIdx !== -1) {
          const [next] = queuedMessages.splice(nextIdx, 1);
          vscode.postMessage({
            type: 'sendMessage',
            text: next.text,
            images: next.images,
            attachments: next.attachments,
          });
          render();
        }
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
        // Patch ONLY the 3 editor toolbar chips without rebuilding DOM or losing text selections/modals!
        patchEditorInfoChipsDom();
      }
      break;
    }
    case 'streamDelta': {
      if (!appState) return;
      const target = appState.activeSession.messages.find(
        (m) => m.id === msg.messageId
      );
      if (!target) return;
      const hadContentBefore = Boolean(target.content);
      const slotsToPatch: StreamSlot[] = [];

      if (typeof msg.replaceThinking === 'string') {
        target.thinking = msg.replaceThinking;
        slotsToPatch.push('thinking');
      } else if (msg.thinkingDelta) {
        target.thinking = (target.thinking || '') + msg.thinkingDelta;
        slotsToPatch.push('thinking');
      }

      if (typeof msg.replaceText === 'string') {
        target.content = msg.replaceText;
        slotsToPatch.push('content');
      } else if (typeof msg.fullText === 'string') {
        target.content = msg.fullText;
        slotsToPatch.push('content');
      } else if (msg.textDelta) {
        target.content = (target.content || '') + msg.textDelta;
        slotsToPatch.push('content');
      }

      // When transitioning from thinking-only to first content chunk, update thinking header once
      // so the pulsing "Thinking..." dot switches to static "Thinking"
      if (!hadContentBefore && Boolean(target.content) && target.thinking) {
        if (!slotsToPatch.includes('thinking')) slotsToPatch.push('thinking');
      }

      if (slotsToPatch.length > 0) {
        scheduleStreamPatch(msg.messageId, ...slotsToPatch);
      }
      break;
    }
    case 'activityUpdate': {
      if (!appState) return;
      appState.liveStatus = msg.liveStatus || null;
      const target = appState.activeSession.messages.find(
        (m) => m.id === msg.messageId
      );
      if (target) {
        const slotsToPatch: StreamSlot[] = ['activity'];
        target.activityLog = msg.activityLog;
        target.toolCalls = msg.toolCalls;

        const prevImgSig = (target.images || []).map((i) => i.id).join(',');
        const nextImgSig = (msg.images || []).map((i: any) => i.id).join(',');
        target.images = msg.images;
        if (prevImgSig !== nextImgSig) {
          slotsToPatch.push('images');
        }

        if (typeof msg.content === 'string' && msg.content !== target.content) {
          target.content = msg.content;
          slotsToPatch.push('content');
        }
        scheduleStreamPatch(msg.messageId, ...slotsToPatch);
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
    case 'addImageAttachment': {
      if (msg.image) {
        pendingImages.push(msg.image);
        render();
        document.getElementById('composer-input')?.focus();
      }
      break;
    }
    case 'sttStatus': {
      if (appState && msg.sttStatus) {
        appState.sttStatus = msg.sttStatus as SttStatus;
        const slot = document.getElementById('stt-slot');
        if (slot) {
          slot.innerHTML = renderSttControlHtml(appState.sttStatus);
        }
        syncLiveTimerLoop();
      }
      break;
    }
    case 'sttTranscript': {
      const spoken = String(msg.text || '').trim();
      if (spoken) {
        const ta = document.getElementById(
          'composer-input'
        ) as HTMLTextAreaElement | null;
        const current = ta ? ta.value : draftText;
        const sep = current.length > 0 && !/\s$/.test(current) ? ' ' : '';
        draftText = current + sep + spoken;
        if (ta) {
          ta.value = draftText;
          ta.style.height = 'auto';
          ta.style.height = `${Math.min(220, Math.max(36, ta.scrollHeight))}px`;
          ta.focus();
          ta.setSelectionRange(draftText.length, draftText.length);
        }
        if (msg.autoSend) {
          sendCurrentDraft();
        }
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
