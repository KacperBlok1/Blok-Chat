import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { estimateCostUsd } from './defaults';
import { PrismDiffProvider } from './diffProvider';
import { streamLlmTurn } from './llmProviders';
import { PrismStorage } from './storage';
import { ChatSession } from './types';
import { openWorkspaceFileInEditor } from './workspaceTools';

const WIN_RESERVED_BASENAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export async function insertCodeIntoEditor(
  ed: vscode.TextEditor | undefined,
  code: string
): Promise<void> {
  if (!ed) {
    const doc = await vscode.workspace.openTextDocument({ content: code });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
    return;
  }
  await ed.edit((editBuilder) => {
    if (!ed.selection.isEmpty) {
      editBuilder.replace(ed.selection, code);
    } else {
      editBuilder.insert(ed.selection.active, code);
    }
  });
  await vscode.window.showTextDocument(ed.document, ed.viewColumn);
}

export async function previewAndApplyCodeDiff(
  ed: vscode.TextEditor | undefined,
  diffProvider: PrismDiffProvider,
  code: string
): Promise<void> {
  if (!ed) {
    vscode.window.showWarningMessage(
      'Otwórz plik w edytorze, aby porównać zmiany (Diff).'
    );
    return;
  }

  const originalDoc = ed.document;
  const originalVersion = originalDoc.version;
  const originalText = originalDoc.getText();
  const capturedSelection = !ed.selection.isEmpty
    ? new vscode.Range(ed.selection.start, ed.selection.end)
    : null;

  let proposedText = code;
  let modeLabel = 'cały plik';

  if (capturedSelection) {
    const startOffset = originalDoc.offsetAt(capturedSelection.start);
    const endOffset = originalDoc.offsetAt(capturedSelection.end);
    proposedText =
      originalText.slice(0, startOffset) +
      code +
      originalText.slice(endOffset);
    modeLabel = `linie ${capturedSelection.start.line + 1}-${capturedSelection.end.line + 1}`;
  }

  const fileName = path.basename(originalDoc.fileName || 'untitled');
  const previewUri = vscode.Uri.parse(
    `${PrismDiffProvider.scheme}:/${Date.now()}/${encodeURIComponent(fileName)}`
  );
  diffProvider.setContent(previewUri, proposedText);

  try {
    await vscode.commands.executeCommand(
      'vscode.diff',
      originalDoc.uri,
      previewUri,
      `Blok-Chat Diff: ${fileName} (${modeLabel})`,
      { preview: true, viewColumn: vscode.ViewColumn.Beside }
    );

    const choice = await vscode.window.showInformationMessage(
      `Zastosować podglądaną zmianę w ${fileName} (${modeLabel})?`,
      'Zastosuj zmianę',
      'Anuluj'
    );

    if (choice !== 'Zastosuj zmianę') {
      return;
    }

    const currentText = originalDoc.getText();
    if (originalDoc.version !== originalVersion && currentText !== originalText) {
      const confirmOverwrite = await vscode.window.showWarningMessage(
        `Plik "${fileName}" został zmodyfikowany ręcznie od momentu otwarcia podglądu Diff. Zastosowanie zmiany nadpisze Twoje nowsze poprawki.`,
        { modal: true },
        'Nadpisz zmiany'
      );
      if (confirmOverwrite !== 'Nadpisz zmiany') {
        return;
      }
    }

    const fullRange = new vscode.Range(
      originalDoc.positionAt(0),
      originalDoc.positionAt(currentText.length)
    );
    const edit = new vscode.WorkspaceEdit();
    edit.replace(originalDoc.uri, fullRange, proposedText);
    await vscode.workspace.applyEdit(edit);
  } finally {
    // Clean up virtual document content and close the temporary diff editor if still active
    diffProvider.deleteContent(previewUri);
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri && activeUri.toString() === previewUri.toString()) {
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    }
    if (!originalDoc.isClosed) {
      await vscode.window.showTextDocument(originalDoc, ed.viewColumn);
    }
  }
}

export async function exportSessionToMarkdown(
  session: ChatSession
): Promise<void> {
  const lines: string[] = [
    `# ${session.title}`,
    '',
    `> Eksport z Blok-Chat (${new Date().toLocaleString('pl-PL')})`,
    '',
  ];
  for (const m of session.messages) {
    lines.push(m.role === 'user' ? '## Użytkownik' : '## Asystent');
    lines.push('');
    if (m.thinking) {
      lines.push('<details><summary>Thinking</summary>');
      lines.push('');
      lines.push(m.thinking);
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
    lines.push(m.content || '');
    lines.push('');
  }
  const doc = await vscode.workspace.openTextDocument({
    content: lines.join('\n'),
    language: 'markdown',
  });
  await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
}

function sanitizeObsidianTitle(raw: string, fallbackDate: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .replace(/\.+$/g, '')
    .trim()
    .slice(0, 80);
  if (!cleaned || WIN_RESERVED_BASENAME.test(cleaned)) {
    return `Notatka z Blok-Chat ${fallbackDate}`;
  }
  return cleaned;
}

export async function saveSessionToObsidianFile(params: {
  storage: PrismStorage;
  session: ChatSession;
  folder: string;
  title: string;
  mode: 'summary' | 'full';
  tagsRaw: string;
  isGenerating: boolean;
  postToast: (text: string, level?: 'info' | 'warn' | 'error') => void;
  refreshState: () => Promise<void>;
}): Promise<void> {
  const {
    storage,
    session,
    folder,
    title,
    mode,
    tagsRaw,
    isGenerating,
    postToast,
    refreshState,
  } = params;

  const cleanDir = folder.trim();
  if (!cleanDir) {
    throw new Error('Podaj ścieżkę folderu w vaultcie Obsidiana.');
  }
  if (mode === 'summary' && isGenerating) {
    throw new Error(
      'Trwa generowanie odpowiedzi. Poczekaj na zakończenie lub wybierz „Zapisz pełną rozmowę”.'
    );
  }

  storage.setObsidianExportDir(cleanDir);
  fs.mkdirSync(cleanDir, { recursive: true });

  const today = new Date().toISOString().slice(0, 10);
  let safeTitle = sanitizeObsidianTitle(
    title.trim() || session.title || '',
    today
  );
  let filePath = path.join(cleanDir, `${safeTitle}.md`);

  if (fs.existsSync(filePath)) {
    const decision = await vscode.window.showWarningMessage(
      `Notatka "${safeTitle}.md" już istnieje w wybranym folderze Obsidiana.`,
      { modal: true },
      'Zapisz jako kopię',
      'Nadpisz'
    );
    if (!decision) {
      return;
    }
    if (decision === 'Zapisz jako kopię') {
      let n = 2;
      while (fs.existsSync(path.join(cleanDir, `${safeTitle} (${n}).md`))) {
        n++;
      }
      safeTitle = `${safeTitle} (${n})`;
      filePath = path.join(cleanDir, `${safeTitle}.md`);
    }
  }

  const tags = tagsRaw
    .split(',')
    .map((t) =>
      t
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, '')
    )
    .filter(Boolean);
  if (tags.length === 0) tags.push('notatka');

  let bodyMd = '';
  if (mode === 'summary' && session.messages.length > 0) {
    postToast('Generuję zwięzłą notatkę do Obsidiana...', 'info');
    const { provider, model } = storage.resolveModelAndProvider(
      session.modelKey
    );
    const apiKey = await storage.getProviderApiKey(provider);
    const transcript = session.messages
      .map((m) => {
        const toolNotes =
          m.toolCalls && m.toolCalls.length > 0
            ? `\n[Narzędzia: ${m.toolCalls
                .map(
                  (tc) =>
                    `${tc.serverId}.${tc.toolName}${typeof tc.args?.path === 'string' ? ` (${tc.args.path})` : ''}`
                )
                .join(', ')}]`
            : '';
        return `[${m.role.toUpperCase()}]: ${m.content || ''}${toolNotes}`;
      })
      .join('\n\n')
      .slice(0, 32_000);

    const res = await streamLlmTurn({
      provider,
      model,
      sampling: storage.getSampling(),
      apiKey,
      systemPrompt:
        'Zamień poniższą rozmowę na zwięzłą, konkretną notatkę Markdown po polsku do Obsidiana. Zacznij od callouta `> [!abstract] W skrócie`, następnie użyj nagłówków od `##` (`## Najważniejsze`, szczegóły/decyzje/komendy w backtickach) i na końcu `## Powiązane` z `[[Projekty]]`. Nie dodawaj YAML frontmattera (dodamy go automatycznie) ani żadnych kluczy API/haseł.',
      turns: [{ role: 'user', content: transcript }],
      tools: [],
      signal: AbortSignal.timeout(90_000),
      callbacks: { onThinkingDelta: () => {}, onTextDelta: () => {} },
    });

    storage.recordUsage(
      {
        timestamp: Date.now(),
        providerId: provider.id,
        modelKey: model.key,
        modelId: model.id,
        modelName: model.name,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
        totalTokens: res.inputTokens + res.outputTokens,
        costUsd: estimateCostUsd(model, res.inputTokens, res.outputTokens),
      },
      res.rateLimit
    );

    bodyMd = res.text.trim();
  } else {
    bodyMd = session.messages
      .map(
        (m) =>
          `## ${m.role === 'user' ? 'Użytkownik' : 'Asystent'}\n\n${m.content || ''}`
      )
      .join('\n\n');
  }

  const fullContent = `---
tags:
${tags.map((t) => `  - ${t}`).join('\n')}
aliases: []
created: ${today}
updated: ${today}
---

# ${safeTitle}

${bodyMd}
`;

  fs.writeFileSync(filePath, fullContent, 'utf8');
  await refreshState();
  postToast(`Zapisano w Obsidianie: ${safeTitle}.md`, 'info');
  const choice = await vscode.window.showInformationMessage(
    `Zapisano notatkę w Obsidianie: ${safeTitle}.md`,
    'Otwórz plik'
  );
  if (choice === 'Otwórz plik') {
    await openWorkspaceFileInEditor(filePath, undefined, {
      allowOutsideWorkspace: true,
    });
  }
}
