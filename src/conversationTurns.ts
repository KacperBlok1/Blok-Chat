import {
  buildCompactionHandoverUserTurn,
  COMPACTION_HANDOVER_ACK,
  estimateSingleMessageTokens,
  foldOlderToolOutput,
  getActiveMessagesWindow,
  HOT_TAIL_TOOL_RESULT_LIMIT,
} from './compaction';
import { estimateTokens } from './defaults';
import { LlmConversationTurn } from './llmProviders';
import { McpManager } from './mcpManager';
import { PrismStorage } from './storage';
import { ChatMessage, ChatSession, ImageAttachment } from './types';
import {
  getWorkspaceToolsTokenOverhead,
  loadProjectRulesFile,
} from './workspaceTools';

const RETAINED_RENDER_TURNS_COUNT = 2;

function collectRetainedImageMessageIndices(
  activeMessages: ChatMessage[]
): Set<number> {
  const indices = new Set<number>();
  for (
    let i = activeMessages.length - 1;
    i >= 0 && indices.size < RETAINED_RENDER_TURNS_COUNT;
    i--
  ) {
    const msg = activeMessages[i];
    if (
      msg.role === 'assistant' &&
      ((msg.images && msg.images.length > 0) ||
        msg.toolCalls?.some((tc) => tc.images && tc.images.length > 0))
    ) {
      indices.add(i);
    }
  }
  return indices;
}

export function formatUserTurnText(msg: ChatMessage): string {
  const parts: string[] = [];
  if (msg.attachments && msg.attachments.length > 0) {
    for (const att of msg.attachments) {
      const lang = att.language || '';
      parts.push(
        `[Załącznik (${att.kind}): ${att.label}]\n\`\`\`${lang}\n${att.content}\n\`\`\``
      );
    }
  }
  if (msg.content) parts.push(msg.content);
  return parts.join('\n\n');
}

export function buildConversationTurns(
  session: ChatSession
): LlmConversationTurn[] {
  const rawTurns: LlmConversationTurn[] = [];
  const activeMessages = getActiveMessagesWindow(session.messages);
  const hotTailStartIdx = Math.max(0, activeMessages.length - 4);

  // Retain visual context from the LAST 2 render turns so Vision models can compare
  // "Before vs After" across iterative Blender/UI adjustments without bloating older history.
  const retainedImageMsgIndices =
    collectRetainedImageMessageIndices(activeMessages);

  for (let msgIdx = 0; msgIdx < activeMessages.length; msgIdx++) {
    const m = activeMessages[msgIdx];
    const isHotTail = msgIdx >= hotTailStartIdx;

    if (m.isCompactionSummary) {
      // Always emit a valid user -> assistant handover pair so Jinja (Qwen/Strata),
      // Anthropic, and Gemini templates keep strict role alternation and treat
      // the summary as verified working memory of the ongoing session.
      rawTurns.push({
        role: 'user',
        content: buildCompactionHandoverUserTurn(
          m.content,
          m.compactionMeta?.touchedFiles
        ),
      });
      rawTurns.push({
        role: 'assistant',
        content: COMPACTION_HANDOVER_ACK,
      });
      continue;
    }

    if (m.role === 'user') {
      const text = formatUserTurnText(m);
      if (!text && (!m.images || m.images.length === 0)) continue;
      rawTurns.push({
        role: 'user',
        content: text || '(załączono obraz)',
        images: m.images,
      });
    } else {
      const hasTools = Boolean(m.toolCalls && m.toolCalls.length > 0);
      const hasText = Boolean(m.content && m.content.trim());
      if (!hasTools && !hasText) continue;

      if (hasTools && m.toolCalls) {
        // Emit real structured tool_calls + tool result turns (NEVER fake "[Narzędzie ...]" text
        // inside assistant content, which causes local models to hallucinate tool runs in plain text!)
        rawTurns.push({
          role: 'assistant',
          content: '',
          toolCalls: m.toolCalls.map((tc, i) => ({
            id: tc.id || `hist_${m.id}_${i}`,
            name: tc.qualifiedName || tc.toolName,
            args: tc.args || {},
          })),
        });

        const keepImagesForTurn = retainedImageMsgIndices.has(msgIdx);
        let attachedTurnImages = false;

        for (let i = 0; i < m.toolCalls.length; i++) {
          const tc = m.toolCalls[i];
          let outText: string;
          if (tc.status === 'error' || tc.status === 'rejected') {
            outText = `ERROR: ${tc.error || 'failed'}`;
          } else if (!isHotTail) {
            outText = foldOlderToolOutput(tc);
          } else {
            const fullRes = tc.resultText || 'ok';
            if (fullRes.length > HOT_TAIL_TOOL_RESULT_LIMIT) {
              outText =
                fullRes.slice(0, HOT_TAIL_TOOL_RESULT_LIMIT) +
                `\n...[wynik narzędzia skrócony z ${fullRes.length} do ${HOT_TAIL_TOOL_RESULT_LIMIT} znaków]...`;
            } else {
              outText = fullRes;
            }
          }

          let turnImages: ImageAttachment[] | undefined;
          if (keepImagesForTurn) {
            if (tc.images && tc.images.length > 0) {
              turnImages = tc.images;
              attachedTurnImages = true;
            } else if (
              i === m.toolCalls.length - 1 &&
              !attachedTurnImages &&
              m.images &&
              m.images.length > 0
            ) {
              turnImages = m.images;
              attachedTurnImages = true;
            }
          }

          rawTurns.push({
            role: 'tool',
            toolCallId: tc.id || `hist_${m.id}_${i}`,
            toolName: tc.qualifiedName || tc.toolName,
            content: outText,
            images: turnImages,
          });
        }
      }

      if (hasText) {
        rawTurns.push({ role: 'assistant', content: m.content });
      } else if (hasTools) {
        // Ensure historical tool-only turns (e.g. stopped during approval or paused at maxToolIterations)
        // close with an assistant turn before the next user message so Anthropic/Gemini/Qwen Jinja
        // never see consecutive tool(user) -> user turns.
        rawTurns.push({
          role: 'assistant',
          content: m.reachedMaxSteps
            ? '(Osiągnięto limit kroków narzędzi w tej turze — oczekuję na kontynuację.)'
            : '(Zatrzymano wykonywanie narzędzi w tej turze.)',
        });
      }
    }
  }

  // Normalize adjacent same-role plain text turns so strict Jinja/Anthropic/Gemini
  // templates never break on consecutive user/user or assistant/assistant messages
  const normalized: LlmConversationTurn[] = [];
  for (const t of rawTurns) {
    const prev = normalized[normalized.length - 1];
    if (
      prev &&
      prev.role === t.role &&
      t.role !== 'tool' &&
      !prev.toolCalls &&
      !t.toolCalls
    ) {
      prev.content = [prev.content, t.content].filter(Boolean).join('\n\n');
      if (t.images && t.images.length > 0) {
        prev.images = [...(prev.images || []), ...t.images];
      }
    } else {
      normalized.push(t);
    }
  }
  return normalized;
}

export function computeSessionContextTokens(params: {
  session: ChatSession;
  storage: PrismStorage;
  mcpManager: McpManager;
  preloadedRules?: { fileName: string; content: string } | null;
}): number {
  const { session, storage, mcpManager, preloadedRules } = params;
  const sysPrompt =
    session.customSystemPrompt !== undefined
      ? session.customSystemPrompt
      : storage.getDefaultSystemPrompt();

  let total = estimateTokens(sysPrompt);
  const mcpOverhead = mcpManager.getActiveToolsTokenOverhead();
  const wsEnabled = storage.getWorkspaceToolsEnabled();
  const wsOverhead = wsEnabled ? getWorkspaceToolsTokenOverhead() : 0;
  total += mcpOverhead + wsOverhead;

  if (storage.getAutoLoadProjectRules()) {
    const rules =
      preloadedRules !== undefined ? preloadedRules : loadProjectRulesFile();
    if (rules) {
      total += estimateTokens(
        `[Zasady projektu z pliku ${rules.fileName}]:\n${rules.content}`
      );
    }
  }
  if (mcpOverhead > 0 || wsOverhead > 0) {
    total += 55;
  }
  if (mcpManager.getActiveTools().some((t) => t.serverId === 'blender')) {
    total += 65;
  }

  const activeMessages = getActiveMessagesWindow(session.messages);
  const hotTailStart = Math.max(0, activeMessages.length - 4);
  const retainedImageMsgIndices =
    collectRetainedImageMessageIndices(activeMessages);
  for (let i = 0; i < activeMessages.length; i++) {
    total += estimateSingleMessageTokens(activeMessages[i], {
      isHotTail: i >= hotTailStart,
      keepImages:
        activeMessages[i].role === 'user' || retainedImageMsgIndices.has(i),
    });
  }
  return total;
}

export function describeLiveToolStatus(
  qualifiedName: string,
  args: Record<string, unknown>
): string {
  const short = qualifiedName.includes('__')
    ? qualifiedName.split('__').slice(1).join('__')
    : qualifiedName;
  const server = qualifiedName.includes('__')
    ? qualifiedName.split('__')[0]
    : 'mcp';
  const p = typeof args?.path === 'string' ? args.path : '';

  switch (qualifiedName) {
    case 'ws__list_files':
      return p
        ? `Przeglądam pliki w ${p}...`
        : 'Przeglądam strukturę projektu...';
    case 'ws__read_file':
      return p ? `Czytam plik ${p}...` : 'Czytam plik...';
    case 'ws__search_files':
      return args?.query
        ? `Szukam „${String(args.query).slice(0, 40)}” w projekcie...`
        : 'Przeszukuję pliki projektu...';
    case 'ws__write_file':
      return p ? `Zapisuję plik ${p}...` : 'Zapisuję plik...';
    case 'ws__edit_file':
      return p ? `Wprowadzam zmiany w ${p}...` : 'Edytuję plik...';
    case 'ws__delete_file':
      return p ? `Usuwam plik ${p}...` : 'Usuwam plik...';
    case 'ws__run_command': {
      const cmd = String(args?.command || '')
        .trim()
        .split(/\r?\n/)[0]
        .slice(0, 56);
      return cmd
        ? `Uruchamiam w terminalu: ${cmd}...`
        : 'Wykonuję komendę w terminalu...';
    }
  }

  if (server === 'blender') {
    if (short === 'execute_blender_code') return 'Wykonuję skrypt w Blenderze...';
    if (
      short === 'render_viewport_to_path' ||
      short === 'render_thumbnail_to_path'
    ) {
      return 'Renderuję podgląd sceny w Blenderze...';
    }
    if (
      short === 'get_objects_summary' ||
      short === 'get_object_detail_summary'
    ) {
      return 'Sprawdzam obiekty na scenie w Blenderze...';
    }
    return `Czekam aż Blender zakończy (${short})...`;
  }

  return `Czekam na odpowiedź z ${server} (${short})...`;
}
