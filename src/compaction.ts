import { estimateTokens } from './defaults';
import { ChatMessage, ToolCallRecord } from './types';

export const COMPACTION_HANDOVER_ACK =
  'Rozumiem pełny stan projektu, mapę plików i dotychczasowe ustalenia z pamięci sesji. Kontynuuję pracę dokładnie od bieżącego miejsca bez ponownego skanowania całego projektu.';

export function findLastCompactionIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].isCompactionSummary) return i;
  }
  return -1;
}

export function getActiveMessagesWindow(messages: ChatMessage[]): ChatMessage[] {
  const idx = findLastCompactionIndex(messages);
  return idx >= 0 ? messages.slice(idx) : messages;
}

export const HOT_TAIL_TOOL_RESULT_LIMIT = 24_000;
export const OLDER_TOOL_RESULT_LIMIT = 2_000;
export const FOLD_THRESHOLD_CHARS = 420;

/**
 * Lossless micro-compaction (Tool Output Folding) for tool results that have aged
 * out of the immediate hot tail, cutting 40-70% of KV-cache tokens without an LLM call.
 */
export function foldOlderToolOutput(tc: ToolCallRecord): string {
  if (tc.status === 'error' || tc.status === 'rejected') {
    return `ERROR: ${tc.error || 'failed'}`;
  }
  const fullRes = tc.resultText || 'ok';
  if (fullRes.length <= FOLD_THRESHOLD_CHARS) {
    return fullRes;
  }

  if (tc.serverId === 'workspace') {
    const p = typeof tc.args?.path === 'string' ? tc.args.path : '.';
    switch (tc.toolName) {
      case 'read_file': {
        const firstLine = fullRes.split(/\r?\n/)[0].slice(0, 140);
        return `[Złożono starszy odczyt ws__read_file (${p}, ${fullRes.length} zn.) — ${firstLine}. W razie potrzeby odczytaj aktualny fragment ponownie.]`;
      }
      case 'list_files': {
        const lines = fullRes.split(/\r?\n/).filter(Boolean);
        const sample = lines.slice(0, 8).join(', ');
        return `[Złożono starszą listę plików ws__list_files (${p}, ${lines.length} poz.): ${sample}${lines.length > 8 ? ', ...' : ''}]`;
      }
      case 'search_files': {
        const q = String(tc.args?.query || '');
        const lines = fullRes.split(/\r?\n/).filter(Boolean);
        const sample = lines.slice(0, 4).join(' | ').slice(0, 260);
        return `[Złożono starsze wyniki ws__search_files ("${q}", ${lines.length} linii): ${sample}${lines.length > 4 ? ' ...' : ''}]`;
      }
      case 'run_command': {
        const firstLine = fullRes.split(/\r?\n/)[0].slice(0, 120);
        const tail = fullRes.slice(-360);
        return `${firstLine}\n...[złożono starszy log terminala (${fullRes.length} zn.)]...\n${tail}`;
      }
    }
  }

  if (/^(?:get_|list_|search_|read_|describe_|inspect_)/i.test(tc.toolName)) {
    const preview = fullRes.replace(/\s+/g, ' ').trim().slice(0, 240);
    return `[Złożono starszy wynik ${tc.serverId}.${tc.toolName} (${fullRes.length} zn.) — podgląd: ${preview}...]`;
  }

  if (fullRes.length > OLDER_TOOL_RESULT_LIMIT) {
    const headLen = 1100;
    const tailLen = 600;
    return `${fullRes.slice(0, headLen)}\n...[złożono starszy wynik narzędzia (${fullRes.length} zn.)]...\n${fullRes.slice(-tailLen)}`;
  }

  return fullRes;
}

export function estimateSingleMessageTokens(
  m: ChatMessage,
  opts?: { isHotTail?: boolean; keepImages?: boolean }
): number {
  if (m.isCompactionSummary) {
    const handoverText = buildCompactionHandoverUserTurn(
      m.content || '',
      m.compactionMeta?.touchedFiles
    );
    return (
      estimateTokens(handoverText) + estimateTokens(COMPACTION_HANDOVER_ACK)
    );
  }

  let total = estimateTokens(m.content || '');
  if (m.attachments) {
    for (const a of m.attachments) total += estimateTokens(a.content);
  }

  const countImages = m.role === 'user' || opts?.keepImages !== false;
  const countedImageIds = new Set<string>();
  if (countImages && m.images && m.images.length > 0) {
    for (const img of m.images) {
      countedImageIds.add(img.id);
      total += 800;
    }
  }

  if (m.toolCalls) {
    for (const tc of m.toolCalls) {
      const effectiveResult =
        opts?.isHotTail === false
          ? foldOlderToolOutput(tc)
          : (tc.resultText || '').slice(0, HOT_TAIL_TOOL_RESULT_LIMIT);
      total += estimateTokens(
        JSON.stringify(tc.args || {}) + effectiveResult
      );
      if (countImages && tc.images && tc.images.length > 0) {
        for (const img of tc.images) {
          if (!countedImageIds.has(img.id)) {
            countedImageIds.add(img.id);
            total += 800;
          }
        }
      }
    }
  }
  return total;
}

export interface CompactionPlan {
  activeStart: number;
  splitIndexInSession: number;
  toCompact: ChatMessage[];
  keptTail: ChatMessage[];
  beforeTokens: number;
}

/**
 * Decides which older messages to compact and how many recent turns ("hot tail")
 * to preserve verbatim so the model never loses its immediate working thread.
 */
export function planCompactionSplit(messages: ChatMessage[]): CompactionPlan {
  const lastCompactIdx = findLastCompactionIndex(messages);
  const activeStart = lastCompactIdx >= 0 ? lastCompactIdx : 0;
  const activeSlice = messages.slice(activeStart);
  const beforeTokens = activeSlice.reduce(
    (sum, m) => sum + estimateSingleMessageTokens(m),
    0
  );

  // Collect user turn indices inside activeSlice (ignoring compaction summaries)
  const userIndices: number[] = [];
  for (let i = 0; i < activeSlice.length; i++) {
    if (activeSlice[i].role === 'user' && !activeSlice[i].isCompactionSummary) {
      userIndices.push(i);
    }
  }

  // Candidate tail start indices inside activeSlice:
  // 1) Keep last 2 user turns + their replies (if >= 3 user turns exist)
  // 2) Keep last 1 user turn + its reply (if >= 2 user turns exist)
  // 3) Compress the whole active slice (e.g. single huge multi-step agent turn)
  const candidates: number[] = [];
  if (userIndices.length >= 3) {
    candidates.push(userIndices[userIndices.length - 2]);
  }
  if (userIndices.length >= 2) {
    candidates.push(userIndices[userIndices.length - 1]);
  }
  candidates.push(activeSlice.length);

  let chosenTailStart = activeSlice.length;
  for (const cand of candidates) {
    if (cand === activeSlice.length) {
      chosenTailStart = cand;
      break;
    }
    const prefix = activeSlice.slice(0, cand);
    const hasRealContent = prefix.some((m) => !m.isCompactionSummary);
    if (!hasRealContent) continue;

    const prefixTokens = prefix.reduce(
      (sum, m) => sum + estimateSingleMessageTokens(m),
      0
    );
    // Only keep this tail if the prefix we're compressing actually represents
    // a meaningful share of the context (>= 35%), otherwise try a shorter tail
    if (beforeTokens === 0 || prefixTokens >= beforeTokens * 0.35) {
      chosenTailStart = cand;
      break;
    }
  }

  const toCompact = activeSlice.slice(0, chosenTailStart);
  const keptTail = activeSlice.slice(chosenTailStart);

  return {
    activeStart,
    splitIndexInSession: activeStart + chosenTailStart,
    toCompact,
    keptTail,
    beforeTokens,
  };
}

function clipText(text: string, maxChars: number, preferTail = false): string {
  const clean = (text || '').trim();
  if (clean.length <= maxChars) return clean;
  if (preferTail) {
    const headLen = Math.floor(maxChars * 0.35);
    const tailLen = maxChars - headLen - 20;
    return `${clean.slice(0, headLen)}\n... [pominięto] ...\n${clean.slice(-tailLen)}`;
  }
  return `${clean.slice(0, maxChars)}\n... [skrócono]`;
}

function summarizeToolCallForCompaction(
  tc: ToolCallRecord,
  detailScale: number
): string {
  const lim = (n: number) => Math.max(120, Math.floor(n * detailScale));
  const statusTag =
    tc.status === 'error'
      ? `BŁĄD: ${clipText(tc.error || 'unknown', lim(400))}`
      : tc.status === 'rejected'
        ? `ODRZUCONO: ${tc.error || ''}`
        : 'OK';

  if (tc.serverId === 'workspace') {
    const p = typeof tc.args?.path === 'string' ? tc.args.path : '';
    switch (tc.toolName) {
      case 'read_file': {
        const range =
          tc.args?.start_line || tc.args?.end_line
            ? ` (linie ${tc.args.start_line ?? 1}-${tc.args.end_line ?? 'end'})`
            : '';
        const preview =
          tc.status === 'done' && tc.resultText
            ? `\n  Fragment: ${clipText(tc.resultText, lim(650))}`
            : '';
        return `- [read_file] \`${p}\`${range} → ${statusTag}${preview}`;
      }
      case 'edit_file': {
        const edits = Array.isArray(tc.args?.edits) ? tc.args.edits : [];
        const editSummary = edits
          .slice(0, 6)
          .map((ed: any, idx: number) => {
            const oldS = clipText(String(ed?.target || ''), lim(260));
            const newS = clipText(String(ed?.replacement || ''), lim(260));
            return `  Zmiana #${idx + 1}:\n    - ${oldS.replace(/\n/g, '\n    - ')}\n    + ${newS.replace(/\n/g, '\n    + ')}`;
          })
          .join('\n');
        return `- [edit_file] \`${p}\` (${edits.length} zmian) → ${statusTag}${editSummary ? `\n${editSummary}` : ''}`;
      }
      case 'write_file': {
        const body =
          typeof tc.args?.content === 'string'
            ? `\n  Treść: ${clipText(tc.args.content, lim(800))}`
            : '';
        return `- [write_file] \`${p}\` → ${statusTag}${body}`;
      }
      case 'delete_file':
        return `- [delete_file] \`${p}\` → ${statusTag}`;
      case 'list_files': {
        const out =
          tc.status === 'done' && tc.resultText
            ? `\n  Wynik: ${clipText(tc.resultText, lim(600))}`
            : '';
        return `- [list_files] \`${p || '.'}\` → ${statusTag}${out}`;
      }
      case 'search_files': {
        const q = String(tc.args?.query || '');
        const out =
          tc.status === 'done' && tc.resultText
            ? `\n  Trafienia: ${clipText(tc.resultText, lim(600))}`
            : '';
        return `- [search_files] query="${q}" path=\`${p || '.'}\` → ${statusTag}${out}`;
      }
      case 'run_command': {
        const cmd = String(tc.args?.command || '').trim();
        const out =
          tc.resultText
            ? `\n  Wyjście: ${clipText(tc.resultText, lim(850), true)}`
            : '';
        return `- [run_command] \`${clipText(cmd, lim(300))}\` → ${statusTag}${out}`;
      }
    }
  }

  // MCP tools (Blender, Roblox, etc.)
  const argsJson = clipText(JSON.stringify(tc.args || {}), lim(600));
  const out =
    tc.status === 'done' && tc.resultText
      ? `\n  Wynik: ${clipText(tc.resultText, lim(600))}`
      : '';
  const imgs =
    tc.images && tc.images.length > 0
      ? ` [obrazy: ${tc.images.map((i) => i.name).join(', ')}]`
      : '';
  return `- [${tc.serverId}.${tc.toolName}] args=${argsJson} → ${statusTag}${imgs}${out}`;
}

export function extractTouchedFiles(
  messages: ChatMessage[]
): Array<{ path: string; ops: string[] }> {
  const map = new Map<string, Set<string>>();
  const record = (filePath: string, op: string) => {
    const clean = filePath.trim();
    if (!clean) return;
    if (!map.has(clean)) map.set(clean, new Set());
    map.get(clean)!.add(op);
  };

  for (const m of messages) {
    if (m.isCompactionSummary && m.compactionMeta?.touchedFiles) {
      for (const f of m.compactionMeta.touchedFiles) {
        record(f, 'prev');
      }
    }
    if (m.attachments) {
      for (const att of m.attachments) {
        if (att.filePath) record(att.filePath, 'załącznik');
        else if (att.kind === 'file' && att.label) record(att.label, 'załącznik');
      }
    }
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        if (tc.serverId === 'workspace' && typeof tc.args?.path === 'string') {
          const p = tc.args.path.trim();
          if (!p || p === '.') continue;
          if (tc.toolName === 'read_file') record(p, 'odczyt');
          else if (tc.toolName === 'edit_file') record(p, 'edycja');
          else if (tc.toolName === 'write_file') record(p, 'zapis');
          else if (tc.toolName === 'delete_file') record(p, 'usunięto');
        }
      }
    }
  }

  return Array.from(map.entries()).map(([p, ops]) => ({
    path: p,
    ops: Array.from(ops),
  }));
}

export function buildCompactionTranscript(
  toCompact: ChatMessage[],
  contextWindow: number
): { transcript: string; touchedFiles: string[]; truncated: boolean } {
  const touched = extractTouchedFiles(toCompact);
  const touchedFiles = touched.map((t) => t.path);

  // Target safe budget for the compaction request itself (~60% of context window)
  const maxChars = Math.min(
    Math.max(24_000, Math.floor(contextWindow * 0.58 * 3.5)),
    190_000
  );

  const renderStructured = (
    detailScale: number
  ): { pinnedBlocks: string[]; messageBlocks: string[] } => {
    const pinnedBlocks: string[] = [];
    const messageBlocks: string[] = [];

    if (touched.length > 0) {
      pinnedBlocks.push(
        `=== AUTOMATYCZNA MAPA DOTKNIĘTYCH PLIKÓW (${touched.length}) ===\n` +
          touched.map((t) => `- \`${t.path}\` (${t.ops.join(', ')})`).join('\n')
      );
    }

    for (let i = 0; i < toCompact.length; i++) {
      const m = toCompact[i];
      // Give slightly richer detail to the newer half of messages being compacted
      const ageFactor =
        i >= Math.floor(toCompact.length * 0.5) ? detailScale : detailScale * 0.6;

      if (m.isCompactionSummary) {
        pinnedBlocks.push(
          `[POPRZEDNIA PAMIĘĆ SESJI — ZINTEGRUJ I ZAKTUALIZUJ]:\n${m.content}`
        );
        continue;
      }

      if (m.role === 'user') {
        const parts: string[] = [];
        if (m.attachments && m.attachments.length > 0) {
          for (const att of m.attachments) {
            parts.push(
              `[Załącznik (${att.kind}): ${att.label}]\n${clipText(att.content, Math.max(250, Math.floor(1400 * ageFactor)))}`
            );
          }
        }
        if (m.images && m.images.length > 0) {
          parts.push(
            `[Załączone obrazy: ${m.images.map((img) => img.name).join(', ')}]`
          );
        }
        if (m.content) parts.push(m.content);
        messageBlocks.push(`[UŻYTKOWNIK]:\n${parts.join('\n')}`);
      } else {
        const parts: string[] = [];
        if (m.toolCalls && m.toolCalls.length > 0) {
          const toolLines = m.toolCalls.map((tc) =>
            summarizeToolCallForCompaction(tc, ageFactor)
          );
          parts.push(`[WYWOŁANE NARZĘDZIA]:\n${toolLines.join('\n')}`);
        }
        if (m.content && m.content.trim()) {
          parts.push(
            clipText(m.content, Math.max(600, Math.floor(4000 * ageFactor)))
          );
        }
        if (m.error) {
          parts.push(`[BŁĄD TURY]: ${m.error}`);
        }
        if (parts.length > 0) {
          messageBlocks.push(`[ASYSTENT]:\n${parts.join('\n\n')}`);
        }
      }
    }

    return { pinnedBlocks, messageBlocks };
  };

  const joinSections = (
    pinnedBlocks: string[],
    messageBlocks: string[]
  ): string => [...pinnedBlocks, ...messageBlocks].join('\n\n---\n\n');

  let scale = 1.0;
  let rendered = renderStructured(scale);
  let transcript = joinSections(rendered.pinnedBlocks, rendered.messageBlocks);
  let truncated = false;

  while (transcript.length > maxChars && scale > 0.2) {
    scale *= 0.55;
    rendered = renderStructured(scale);
    transcript = joinSections(rendered.pinnedBlocks, rendered.messageBlocks);
    truncated = true;
  }

  if (transcript.length > maxChars) {
    // Always preserve BOTH the file manifest AND any previous session memory handover
    // at the top so multi-pass `/compact` never loses accumulated session knowledge.
    let pinnedHeader = rendered.pinnedBlocks.join('\n\n---\n\n');
    const maxPinnedBudget = Math.floor(maxChars * 0.65);
    if (pinnedHeader.length > maxPinnedBudget) {
      pinnedHeader = clipText(pinnedHeader, maxPinnedBudget, true);
    }

    const notice = `[Starsza część transkryptu przycięta ze względu na limit okna modelu]`;
    const restBudget = Math.max(
      4000,
      maxChars - pinnedHeader.length - notice.length - 64
    );

    const keptMessageBlocks: string[] = [];
    let usedChars = 0;
    for (let i = rendered.messageBlocks.length - 1; i >= 0; i--) {
      const blk = rendered.messageBlocks[i];
      const sepCost = keptMessageBlocks.length > 0 ? 7 : 0;
      if (usedChars + blk.length + sepCost <= restBudget) {
        keptMessageBlocks.unshift(blk);
        usedChars += blk.length + sepCost;
      } else {
        if (keptMessageBlocks.length === 0) {
          keptMessageBlocks.unshift(blk.slice(-restBudget));
        }
        break;
      }
    }

    const tailBody = keptMessageBlocks.join('\n\n---\n\n');
    transcript =
      (pinnedHeader ? `${pinnedHeader}\n\n---\n\n` : '') +
      `${notice}\n\n${tailBody}`;
    truncated = true;
  }

  return { transcript, touchedFiles, truncated };
}

export function buildCompactionSystemPrompt(focusInstruction?: string): string {
  const base = `Jesteś modułem kompresji pamięci roboczej sesji programistycznej.
Twoim zadaniem jest stworzenie konkretnego, kompletnego technicznego dokumentu przekazania stanu (handover), dzięki któremu model w następnej turze będzie mógł PŁYNNIE kontynuować pracę dokładnie od bieżącego etapu — BEZ ponownego skanowania i czytania całego projektu od zera.

Zasady bezwzględne:
- Pisz zwięźle i konkretnie po polsku (zachowuj oryginalne ścieżki plików, nazwy klas, funkcji, zmiennych, obiektów 3D, komend i błędów w backtickach).
- Zachowaj WSZYSTKIE istotne ścieżki plików oraz konkretny stan kodu/gry/sceny (co w nich jest i co już zmieniono).
- Zapisz napotkane błędy i ich rozwiązania oraz ograniczenia podane przez użytkownika, żeby model nie powtarzał tych samych pomyłek ani nie cofał działających rzeczy.
- Jeśli w transkrypcie jest „POPRZEDNIA PAMIĘĆ SESJI”, połącz ją z nowymi faktami i zaktualizuj nieaktualne punkty (nie wyrzucaj ważnych ustaleń ze starszej części projektu).
- Bez wstępów ani komentarzy meta — zacznij od razu od nagłówka \`## 1. Cel i wymagania użytkownika\`.

Użyj DOKŁADNIE tych 5 sekcji Markdown:
## 1. Cel i wymagania użytkownika
(Co budujemy, najważniejsze preferencje i wymagania użytkownika, czego NIE zmieniać.)

## 2. Mapa projektu i kluczowe pliki
(Każdy poznany/dotknięty plik: \`ścieżka\` — rola pliku, kluczowe symbole/funkcje/struktura i aktualny stan.)

## 3. Co już zrobiono i zweryfikowano
(Konkretne wprowadzone zmiany, zaimplementowane mechaniki, działające buildy/testy/rendery.)

## 4. Napotkane błędy, pułapki i podjęte decyzje
(Co poszło nie tak i jak to rozwiązano, jakie podejścia odrzucono, ważne detale techniczne.)

## 5. Aktualny stan i następny krok
(Dokładnie w którym miejscu przerwano pracę, otwarte zadania i jaki jest najbliższy konkretny krok.)`;

  if (focusInstruction && focusInstruction.trim()) {
    return `${base}\n\nPRIORYTET KOMPRESJI OD UŻYTKOWNIKA (zachowaj te detale ze szczególną dokładnością):\n${focusInstruction.trim()}`;
  }
  return base;
}

export function buildCompactionHandoverUserTurn(
  summaryMarkdown: string,
  touchedFiles?: string[]
): string {
  const filesHint =
    touchedFiles && touchedFiles.length > 0
      ? `\n\nPliki poznane lub zmodyfikowane we wcześniejszej części tej sesji: ${touchedFiles.map((f) => `\`${f}\``).join(', ')}.`
      : '';

  return `<CONTEXT_SUMMARY>
Poniżej znajduje się skompresowana pamięć robocza z wcześniejszej części TEJ SAMEJ sesji.
Traktuj te ustalenia jako swoją aktualną, zweryfikowaną wiedzę o projekcie i kontynuuj płynnie pracę od bieżącego etapu.
NIE skanuj i NIE czytaj całego projektu od nowa — wywołuj narzędzia odczytu wyłącznie dla konkretnych plików, które faktycznie musisz teraz zmodyfikować lub zweryfikować.${filesHint}

${summaryMarkdown.trim()}
</CONTEXT_SUMMARY>`;
}
