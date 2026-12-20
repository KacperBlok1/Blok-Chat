import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  BLENDER_ESSENTIAL_TOOLS,
  estimateCostUsd,
  estimateTokens,
} from './defaults';
import { PrismDiffProvider } from './diffProvider';
import {
  fetchProviderLatestModels,
  LlmConversationTurn,
  streamLlmTurn,
} from './llmProviders';
import { loadLocalImageAsAttachment, McpManager } from './mcpManager';
import { PrismStorage } from './storage';
import {
  ActivityStep,
  ChatMessage,
  ChatSession,
  ContextAttachment,
  ImageAttachment,
  LiveStatus,
  McpServerConfig,
  PendingApproval,
  PermissionMode,
  ProviderVendor,
  SamplingSettings,
  StateSnapshot,
  ToolCallRecord,
} from './types';
import {
  buildPendingApproval,
  executeWorkspaceTool,
  findWorkspaceFiles,
  getWorkspaceTools,
  getWorkspaceToolsTokenOverhead,
  isWorkspaceTool,
  loadProjectRulesFile,
  openWorkspaceFileInEditor,
  readWorkspaceFileAttachment,
  requiresApproval,
  revertCheckpointEntries,
  snapshotFileForCheckpoint,
} from './workspaceTools';

export class PrismChatController {
  private panel: vscode.WebviewPanel | undefined;
  private lastCodeEditor: vscode.TextEditor | undefined;
  private abortController: AbortController | null = null;
  private isGenerating = false;
  private liveStatus: LiveStatus | null = null;
  private isSyncingModels = false;
  private pendingApproval: PendingApproval | null = null;
  private approvalResolver:
    | ((decision: { approved: boolean; reason?: string }) => void)
    | null = null;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly storage: PrismStorage,
    private readonly mcpManager: McpManager,
    private readonly diffProvider: PrismDiffProvider
  ) {
    this.lastCodeEditor = vscode.window.activeTextEditor;

    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed && ed.document.uri.scheme !== PrismDiffProvider.scheme) {
          this.lastCodeEditor = ed;
          void this.postState();
        }
      }),
      vscode.window.onDidChangeTextEditorSelection((ev) => {
        if (
          ev.textEditor &&
          ev.textEditor.document.uri.scheme !== PrismDiffProvider.scheme
        ) {
          this.lastCodeEditor = ev.textEditor;
          void this.postEditorInfo();
        }
      }),
      vscode.languages.onDidChangeDiagnostics(() => {
        void this.postEditorInfo();
      })
    );

    this.mcpManager.setOnChange(() => {
      void this.postState();
    });

    this.mcpManager.syncConfigs(this.storage.getMcpConfigs());
  }

  open(beside = false): void {
    const column = beside
      ? vscode.ViewColumn.Beside
      : vscode.ViewColumn.Active;

    if (this.panel) {
      this.panel.reveal(column);
      void this.postState();
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'blokChatPanel',
      'Blok-Chat',
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.context.extensionUri, 'dist'),
          vscode.Uri.joinPath(this.context.extensionUri, 'media'),
        ],
      }
    );

    this.panel.iconPath = vscode.Uri.joinPath(
      this.context.extensionUri,
      'media',
      'icon.png'
    );

    this.panel.webview.html = this.getHtml(this.panel.webview);

    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });

    this.panel.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg);
    });
  }

  attachSelectionToChat(openBeside = true): void {
    const ed = this.getTargetEditor();
    if (!ed || ed.selection.isEmpty) {
      vscode.window.showInformationMessage(
        'Zaznacz najpierw fragment kodu w edytorze.'
      );
      return;
    }
    const att = this.buildSelectionAttachment(ed);
    this.open(openBeside);
    setTimeout(() => {
      this.panel?.webview.postMessage({
        type: 'addAttachment',
        attachment: att,
      });
    }, 120);
  }

  attachActiveFileToChat(openBeside = true): void {
    const ed = this.getTargetEditor();
    if (!ed) {
      vscode.window.showInformationMessage('Brak aktywnego pliku w edytorze.');
      return;
    }
    const att = this.buildFileAttachment(ed);
    this.open(openBeside);
    setTimeout(() => {
      this.panel?.webview.postMessage({
        type: 'addAttachment',
        attachment: att,
      });
    }, 120);
  }

  attachProblemsToChat(openBeside = true): void {
    const att = this.buildProblemsAttachment();
    if (!att) {
      vscode.window.showInformationMessage(
        'Brak błędów ani ostrzeżeń w zakładce Problems.'
      );
      return;
    }
    this.open(openBeside);
    setTimeout(() => {
      this.panel?.webview.postMessage({
        type: 'addAttachment',
        attachment: att,
      });
    }, 120);
  }

  private getTargetEditor(): vscode.TextEditor | undefined {
    const active = vscode.window.activeTextEditor;
    if (active && active.document.uri.scheme !== PrismDiffProvider.scheme) {
      this.lastCodeEditor = active;
      return active;
    }
    if (this.lastCodeEditor && !this.lastCodeEditor.document.isClosed) {
      return this.lastCodeEditor;
    }
    return vscode.window.visibleTextEditors.find(
      (e) => e.document.uri.scheme !== PrismDiffProvider.scheme
    );
  }

  private buildSelectionAttachment(ed: vscode.TextEditor): ContextAttachment {
    const sel = ed.selection;
    const text = ed.document.getText(sel);
    const startLine = sel.start.line + 1;
    const endLine = sel.end.line + 1;
    const fileName = path.basename(ed.document.fileName || 'untitled');
    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'selection',
      label: `${fileName}:${startLine}-${endLine}`,
      filePath: ed.document.fileName,
      language: ed.document.languageId,
      content: text,
    };
  }

  private buildFileAttachment(ed: vscode.TextEditor): ContextAttachment {
    const text = ed.document.getText();
    const fileName = path.basename(ed.document.fileName || 'untitled');
    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'file',
      label: fileName,
      filePath: ed.document.fileName,
      language: ed.document.languageId,
      content: text,
    };
  }

  private buildProblemsAttachment(): ContextAttachment | null {
    const ed = this.getTargetEditor();
    const entries: Array<[vscode.Uri, readonly vscode.Diagnostic[]]> = [];

    if (ed) {
      const diags = vscode.languages
        .getDiagnostics(ed.document.uri)
        .filter(
          (d) =>
            d.severity === vscode.DiagnosticSeverity.Error ||
            d.severity === vscode.DiagnosticSeverity.Warning
        );
      if (diags.length > 0) entries.push([ed.document.uri, diags]);
    }

    if (entries.length === 0) {
      for (const [uri, diags] of vscode.languages.getDiagnostics()) {
        const filtered = diags.filter(
          (d) =>
            d.severity === vscode.DiagnosticSeverity.Error ||
            d.severity === vscode.DiagnosticSeverity.Warning
        );
        if (filtered.length > 0) entries.push([uri, filtered]);
      }
    }

    if (entries.length === 0) return null;

    const lines: string[] = [];
    let count = 0;
    for (const [uri, diags] of entries) {
      const rel = vscode.workspace.asRelativePath(uri, false);
      for (const d of diags.slice(0, 30)) {
        const sev =
          d.severity === vscode.DiagnosticSeverity.Error ? 'ERROR' : 'WARN';
        const line = d.range.start.line + 1;
        const col = d.range.start.character + 1;
        lines.push(`[${sev}] ${rel}:${line}:${col} — ${d.message}`);
        count++;
      }
    }

    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'problems',
      label: `Problems (${count})`,
      content: lines.join('\n'),
    };
  }

  private getEditorInfo() {
    const ed = this.getTargetEditor();
    if (!ed) return undefined;
    const diags = vscode.languages
      .getDiagnostics(ed.document.uri)
      .filter(
        (d) =>
          d.severity === vscode.DiagnosticSeverity.Error ||
          d.severity === vscode.DiagnosticSeverity.Warning
      );
    return {
      fileName: path.basename(ed.document.fileName || 'untitled'),
      hasSelection: !ed.selection.isEmpty,
      selectionLines: ed.selection.isEmpty
        ? undefined
        : `${ed.selection.start.line + 1}-${ed.selection.end.line + 1}`,
      problemCount: diags.length,
    };
  }

  private async postEditorInfo(): Promise<void> {
    if (!this.panel) return;
    this.panel.webview.postMessage({
      type: 'editorInfo',
      activeEditorInfo: this.getEditorInfo(),
    });
  }

  private computeSessionContextTokens(session: ChatSession): number {
    const sysPrompt =
      session.customSystemPrompt !== undefined
        ? session.customSystemPrompt
        : this.storage.getDefaultSystemPrompt();

    let total = estimateTokens(sysPrompt);
    total += this.mcpManager.getActiveToolsTokenOverhead();
    if (this.storage.getWorkspaceToolsEnabled()) {
      total += getWorkspaceToolsTokenOverhead();
    }

    for (const m of session.messages) {
      total += estimateTokens(m.content || '');
      if (m.attachments) {
        for (const a of m.attachments) total += estimateTokens(a.content);
      }
      if (m.toolCalls) {
        for (const tc of m.toolCalls) {
          total += estimateTokens(
            JSON.stringify(tc.args || {}) + (tc.resultText || '')
          );
        }
      }
      if (m.images && m.images.length > 0) {
        total += m.images.length * 800;
      }
    }
    return total;
  }

  private async postState(): Promise<void> {
    if (!this.panel) return;
    const activeSession = this.storage.getActiveSession();
    const providers = await this.storage.getProvidersWithKeyStatus();
    const rulesInfo = loadProjectRulesFile();
    const snapshot: StateSnapshot = {
      sessions: this.storage.listSessionSummaries().map((s) => ({
        id: s.id,
        title: s.title,
        updatedAt: s.updatedAt,
        messageCount: s.messageCount,
      })),
      activeSession,
      providers,
      availableModels: this.storage.getAvailableModels(),
      sampling: this.storage.getSampling(),
      defaultSystemPrompt: this.storage.getDefaultSystemPrompt(),
      mcpConfigs: this.storage.getMcpConfigs(),
      mcpStates: this.mcpManager.getStates(),
      activeContextTokens: this.computeSessionContextTokens(activeSession),
      mcpToolsTokenOverhead: this.mcpManager.getActiveToolsTokenOverhead(),
      workspaceToolsEnabled: this.storage.getWorkspaceToolsEnabled(),
      workspaceToolsTokenOverhead: this.storage.getWorkspaceToolsEnabled()
        ? getWorkspaceToolsTokenOverhead()
        : 0,
      permissionMode: this.storage.getPermissionMode(),
      pendingApproval: this.pendingApproval,
      projectRulesFile: rulesInfo?.fileName,
      autoLoadProjectRules: this.storage.getAutoLoadProjectRules(),
      obsidianExportDir: this.storage.getObsidianExportDir(),
      isGenerating: this.isGenerating,
      liveStatus: this.liveStatus,
      isSyncingModels: this.isSyncingModels,
      usage: this.storage.getUsageDashboard(),
      activeEditorInfo: this.getEditorInfo(),
    };
    this.panel.webview.postMessage({ type: 'state', state: snapshot });
  }

  private async syncProviderModels(
    providerId: ProviderVendor,
    silent = false
  ): Promise<boolean> {
    const provider = this.storage.getProvider(providerId);
    const apiKey = await this.storage.getProviderApiKey(provider);
    try {
      const models = await fetchProviderLatestModels(provider, apiKey);
      if (models.length > 0) {
        this.storage.updateProvider(providerId, {
          models,
          lastSyncedAt: Date.now(),
          syncError: undefined,
        });
        if (!silent) {
          this.panel?.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: `${provider.vendorLabel}: pobrano ${models.length} najnowszych modeli.`,
          });
        }
        return true;
      }
      this.storage.updateProvider(providerId, {
        syncError: 'Serwer zwrócił pustą listę modeli.',
      });
      return false;
    } catch (err: any) {
      const msg = err?.message || String(err);
      this.storage.updateProvider(providerId, { syncError: msg });
      if (!silent) {
        this.panel?.webview.postMessage({
          type: 'toast',
          level: 'warn',
          text: `${provider.vendorLabel}: ${msg}`,
        });
      }
      return false;
    }
  }

  private async syncAllEnabledProviders(silent = false): Promise<void> {
    if (this.isSyncingModels) return;
    this.isSyncingModels = true;
    await this.postState();

    let okCount = 0;
    const enabled = this.storage.getProviders().filter((p) => p.enabled);
    await Promise.all(
      enabled.map(async (p) => {
        const ok = await this.syncProviderModels(p.id, true);
        if (ok) okCount++;
      })
    );

    this.isSyncingModels = false;
    await this.postState();

    if (!silent) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: okCount > 0 ? 'info' : 'warn',
        text:
          okCount > 0
            ? `Odświeżono najnowsze modele z ${okCount}/${enabled.length} aktywnych dostawców.`
            : 'Nie udało się zaciągnąć live modeli — sprawdź klucze API lub adres lokalnego serwera.',
      });
    }
  }

  private async handleMessage(msg: any): Promise<void> {
    try {
      switch (msg.type) {
        case 'ready':
          await this.postState();
          // Background live sync of ALL enabled providers if never synced or stale (> 2h)
          {
            const staleCutoff = Date.now() - 2 * 3600 * 1000;
            const needsRefresh = this.storage
              .getProviders()
              .some(
                (p) =>
                  p.enabled &&
                  (!p.lastSyncedAt || p.lastSyncedAt < staleCutoff)
              );
            if (needsRefresh) {
              void this.syncAllEnabledProviders(true);
            }
          }
          break;

        case 'sendMessage':
          await this.runUserMessage(
            String(msg.text || ''),
            Array.isArray(msg.images) ? msg.images : [],
            Array.isArray(msg.attachments) ? msg.attachments : []
          );
          break;

        case 'stopGeneration':
          if (this.approvalResolver) {
            const resolve = this.approvalResolver;
            this.approvalResolver = null;
            this.pendingApproval = null;
            resolve({ approved: false, reason: 'Zatrzymano generowanie.' });
          }
          this.abortController?.abort();
          break;

        case 'toggleWorkspaceTools':
          this.storage.setWorkspaceToolsEnabled(Boolean(msg.enabled));
          await this.postState();
          break;

        case 'setPermissionMode': {
          const mode = String(msg.mode || 'ask_important') as PermissionMode;
          if (
            mode === 'ask_all' ||
            mode === 'ask_important' ||
            mode === 'bypass'
          ) {
            this.storage.setPermissionMode(mode);
            if (mode === 'bypass' && this.approvalResolver) {
              const resolve = this.approvalResolver;
              this.approvalResolver = null;
              this.pendingApproval = null;
              resolve({ approved: true });
            }
            await this.postState();
          }
          break;
        }

        case 'approvalDecision': {
          if (
            !this.pendingApproval ||
            !this.approvalResolver ||
            (msg.approvalId && msg.approvalId !== this.pendingApproval.id)
          ) {
            break;
          }
          const decision = String(msg.decision || 'reject');
          if (decision === 'allow_bypass') {
            this.storage.setPermissionMode('bypass');
          }
          const resolve = this.approvalResolver;
          this.approvalResolver = null;
          this.pendingApproval = null;
          resolve({
            approved: decision === 'allow' || decision === 'allow_bypass',
            reason: typeof msg.reason === 'string' ? msg.reason : undefined,
          });
          await this.postState();
          break;
        }

        case 'editAndResend':
          await this.handleEditAndResend(
            String(msg.messageId),
            String(msg.newText || '')
          );
          break;

        case 'regenerate':
          await this.handleRegenerate(String(msg.messageId));
          break;

        case 'newSession':
          this.abortController?.abort();
          this.storage.createSession();
          await this.postState();
          break;

        case 'refreshHistory':
          await this.postState();
          break;

        case 'selectSession':
          this.abortController?.abort();
          this.storage.setActiveSession(String(msg.id));
          await this.postState();
          break;

        case 'deleteSession':
          this.abortController?.abort();
          this.storage.deleteSession(String(msg.id));
          await this.postState();
          break;

        case 'renameSession':
          this.storage.renameSession(String(msg.id), String(msg.title || ''));
          await this.postState();
          break;

        case 'selectModel': {
          const s = this.storage.getActiveSession();
          s.modelKey = String(msg.modelKey);
          s.updatedAt = Date.now();
          this.storage.save();
          await this.postState();
          break;
        }

        case 'toggleProvider': {
          const id = String(msg.id) as ProviderVendor;
          this.storage.updateProvider(id, { enabled: Boolean(msg.enabled) });
          await this.postState();
          break;
        }

        case 'saveProviderConfig': {
          const id = String(msg.id) as ProviderVendor;
          const baseUrl = String(msg.baseUrl || '').trim();
          const apiKey = typeof msg.apiKey === 'string' ? msg.apiKey : '__KEEP__';
          if (baseUrl) {
            this.storage.updateProvider(id, { baseUrl });
          }
          if (apiKey !== '__KEEP__') {
            await this.storage.setProviderApiKey(id, apiKey);
          }
          await this.syncProviderModels(id, false);
          await this.postState();
          break;
        }

        case 'syncProvider': {
          const id = String(msg.id) as ProviderVendor;
          this.isSyncingModels = true;
          await this.postState();
          await this.syncProviderModels(id, false);
          this.isSyncingModels = false;
          await this.postState();
          break;
        }

        case 'syncAllProviders':
          await this.syncAllEnabledProviders(false);
          break;

        case 'addCustomModel': {
          const providerId = String(msg.providerId) as ProviderVendor;
          const modelId = String(msg.modelId || '').trim();
          if (modelId) {
            const added = this.storage.addCustomModel(providerId, modelId);
            const s = this.storage.getActiveSession();
            s.modelKey = added.key;
            this.storage.save();
            await this.postState();
            this.panel?.webview.postMessage({
              type: 'toast',
              level: 'info',
              text: `Dodano model: ${added.name}`,
            });
          }
          break;
        }

        case 'saveSampling': {
          this.storage.setSampling(msg.sampling as Partial<SamplingSettings>);
          await this.postState();
          break;
        }

        case 'setThinkingLevel': {
          this.storage.setSampling({ thinkingLevel: msg.level });
          await this.postState();
          break;
        }

        case 'setCustomSystemPrompt': {
          const s = this.storage.getActiveSession();
          s.customSystemPrompt = String(msg.prompt ?? '');
          s.updatedAt = Date.now();
          this.storage.save();
          await this.postState();
          break;
        }

        case 'setDefaultSystemPrompt': {
          const prompt = String(msg.prompt ?? '');
          this.storage.setDefaultSystemPrompt(prompt);
          const s = this.storage.getActiveSession();
          s.customSystemPrompt = undefined;
          this.storage.save();
          await this.postState();
          break;
        }

        case 'toggleMcpServer': {
          const configs = this.storage.getMcpConfigs();
          const target = configs.find((c) => c.id === msg.id);
          if (target) {
            target.enabled = Boolean(msg.enabled);
            this.storage.setMcpConfigs(configs);
            this.mcpManager.syncConfigs(configs);
            await this.postState();
          }
          break;
        }

        case 'restartMcpServer': {
          const cfg = this.storage
            .getMcpConfigs()
            .find((c) => c.id === msg.id);
          if (cfg) {
            cfg.enabled = true;
            this.storage.save();
            await this.mcpManager.connectServer(cfg);
            await this.postState();
          }
          break;
        }

        case 'setMcpEnabledTools': {
          const configs = this.storage.getMcpConfigs();
          const target = configs.find((c) => c.id === msg.id);
          if (target) {
            target.enabledTools =
              msg.enabledTools === null
                ? null
                : Array.isArray(msg.enabledTools)
                  ? msg.enabledTools.map(String)
                  : [];
            this.storage.setMcpConfigs(configs);
            this.mcpManager.syncConfigs(configs);
            await this.postState();
          }
          break;
        }

        case 'applyBlenderEssentialPreset': {
          const configs = this.storage.getMcpConfigs();
          const target = configs.find((c) => c.id === msg.id);
          if (target) {
            target.enabledTools = [...BLENDER_ESSENTIAL_TOOLS];
            this.storage.setMcpConfigs(configs);
            this.mcpManager.syncConfigs(configs);
            await this.postState();
          }
          break;
        }

        case 'saveMcpServer': {
          const cfg = msg.config as McpServerConfig;
          if (cfg && cfg.id && cfg.command) {
            this.storage.upsertMcpConfig(cfg);
            this.mcpManager.syncConfigs(this.storage.getMcpConfigs());
            await this.postState();
          }
          break;
        }

        case 'deleteMcpServer':
          this.storage.deleteMcpConfig(String(msg.id));
          this.mcpManager.syncConfigs(this.storage.getMcpConfigs());
          await this.postState();
          break;

        case 'importClineMcp': {
          const imported = this.importFromCline();
          await this.postState();
          this.panel?.webview.postMessage({
            type: 'toast',
            level: imported > 0 ? 'info' : 'warn',
            text:
              imported > 0
                ? `Zaimportowano ${imported} serwer(y) MCP z Cline.`
                : 'Nie znaleziono nowych serwerów MCP w konfiguracji Cline.',
          });
          break;
        }

        case 'attachSelection': {
          const ed = this.getTargetEditor();
          if (!ed || ed.selection.isEmpty) {
            this.panel?.webview.postMessage({
              type: 'toast',
              level: 'warn',
              text: 'Brak zaznaczonego tekstu w ostatnim pliku kodu.',
            });
          } else {
            this.panel?.webview.postMessage({
              type: 'addAttachment',
              attachment: this.buildSelectionAttachment(ed),
            });
          }
          break;
        }

        case 'attachActiveFile': {
          const ed = this.getTargetEditor();
          if (!ed) {
            this.panel?.webview.postMessage({
              type: 'toast',
              level: 'warn',
              text: 'Otwórz najpierw plik kodu w VS Code.',
            });
          } else {
            this.panel?.webview.postMessage({
              type: 'addAttachment',
              attachment: this.buildFileAttachment(ed),
            });
          }
          break;
        }

        case 'attachProblems': {
          const att = this.buildProblemsAttachment();
          if (!att) {
            this.panel?.webview.postMessage({
              type: 'toast',
              level: 'info',
              text: 'Brak błędów ani ostrzeżeń w zakładce Problems.',
            });
          } else {
            this.panel?.webview.postMessage({
              type: 'addAttachment',
              attachment: att,
            });
          }
          break;
        }

        case 'insertCode':
          await this.insertCodeInEditor(String(msg.code || ''));
          break;

        case 'diffCode':
          await this.previewCodeDiff(
            String(msg.code || ''),
            msg.language ? String(msg.language) : undefined
          );
          break;

        case 'newFileFromCode': {
          const doc = await vscode.workspace.openTextDocument({
            content: String(msg.code || ''),
            language: msg.language ? String(msg.language) : undefined,
          });
          await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
          break;
        }

        case 'compactSession':
          await this.compactActiveSession();
          break;

        case 'exportMarkdown':
          await this.exportActiveSessionToMarkdown();
          break;

        case 'quickBlenderSnapshot':
          await this.captureQuickBlenderSnapshot();
          break;

        case 'resetUsage': {
          const scope = String(msg.scope || 'all') as 'all' | '5h';
          this.storage.resetUsage(scope);
          await this.postState();
          this.panel?.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: 'Wyczyszczono statystyki zużycia.',
          });
          break;
        }

        case 'searchWorkspaceFiles': {
          const query = String(msg.query || '');
          const files = findWorkspaceFiles(query, 16);
          this.panel?.webview.postMessage({
            type: 'mentionResults',
            query,
            files,
          });
          break;
        }

        case 'attachWorkspaceFile': {
          const relPath = String(msg.path || '');
          const att = readWorkspaceFileAttachment(relPath);
          this.panel?.webview.postMessage({
            type: 'addAttachment',
            attachment: att,
          });
          break;
        }

        case 'openFile': {
          const filePath = String(msg.path || '');
          const line = msg.line ? Number(msg.line) : undefined;
          const ok = await openWorkspaceFileInEditor(filePath, line);
          if (!ok) {
            this.panel?.webview.postMessage({
              type: 'toast',
              level: 'warn',
              text: `Nie znaleziono pliku: ${filePath}`,
            });
          }
          break;
        }

        case 'toggleAutoLoadRules': {
          this.storage.setAutoLoadProjectRules(Boolean(msg.enabled));
          await this.postState();
          break;
        }

        case 'revertCheckpoint': {
          const messageId = String(msg.messageId || '');
          const session = this.storage.getActiveSession();
          const targetMsg = session.messages.find((m) => m.id === messageId);
          if (
            !targetMsg ||
            !targetMsg.checkpoint ||
            targetMsg.checkpoint.length === 0
          ) {
            break;
          }
          const restored = revertCheckpointEntries(targetMsg.checkpoint);
          targetMsg.checkpointReverted = true;
          this.storage.save();
          await this.postState();
          this.panel?.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: `Cofnięto zmiany (${restored.length} plik/i).`,
          });
          break;
        }

        case 'saveToObsidian': {
          await this.saveSessionToObsidian(
            String(msg.folder || ''),
            String(msg.title || ''),
            String(msg.mode || 'summary') as 'summary' | 'full',
            String(msg.tags || 'notatka, ai')
          );
          break;
        }
      }
    } catch (err: any) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'error',
        text: err?.message || String(err),
      });
    }
  }

  private importFromCline(): number {
    const home = os.homedir();
    const candidates = [
      path.join(home, '.cline', 'data', 'settings', 'cline_mcp_settings.json'),
      path.join(
        process.env.APPDATA || '',
        'Code',
        'User',
        'globalStorage',
        'saoudrizwan.claude-dev',
        'settings',
        'cline_mcp_settings.json'
      ),
    ];
    let count = 0;
    const existing = this.storage.getMcpConfigs();
    for (const file of candidates) {
      if (!file || !fs.existsSync(file)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        const servers = parsed?.mcpServers || {};
        for (const [id, cfg] of Object.entries<any>(servers)) {
          if (!cfg?.command) continue;
          const idx = existing.findIndex((c) => c.id === id);
          const next: McpServerConfig = {
            id,
            command: String(cfg.command),
            args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
            env: cfg.env && typeof cfg.env === 'object' ? cfg.env : undefined,
            cwd: cfg.cwd ? String(cfg.cwd) : undefined,
            enabled: idx >= 0 ? existing[idx].enabled : true,
            enabledTools: idx >= 0 ? existing[idx].enabledTools : null,
            timeoutSeconds: typeof cfg.timeout === 'number' ? cfg.timeout : 180,
          };
          if (idx >= 0) existing[idx] = next;
          else existing.push(next);
          count++;
        }
      } catch {
        // ignore
      }
    }
    if (count > 0) {
      this.storage.setMcpConfigs(existing);
      this.mcpManager.syncConfigs(existing);
    }
    return count;
  }

  private async insertCodeInEditor(code: string): Promise<void> {
    const ed = this.getTargetEditor();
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

  private async previewCodeDiff(code: string, _language?: string): Promise<void> {
    const ed = this.getTargetEditor();
    if (!ed) {
      vscode.window.showWarningMessage(
        'Otwórz plik w edytorze, aby porównać zmiany (Diff).'
      );
      return;
    }

    const originalDoc = ed.document;
    const originalText = originalDoc.getText();
    let proposedText = code;
    let modeLabel = 'cały plik';

    if (!ed.selection.isEmpty) {
      const startOffset = originalDoc.offsetAt(ed.selection.start);
      const endOffset = originalDoc.offsetAt(ed.selection.end);
      proposedText =
        originalText.slice(0, startOffset) +
        code +
        originalText.slice(endOffset);
      modeLabel = `linie ${ed.selection.start.line + 1}-${ed.selection.end.line + 1}`;
    }

    const fileName = path.basename(originalDoc.fileName || 'untitled');
    const previewUri = vscode.Uri.parse(
      `${PrismDiffProvider.scheme}:/${Date.now()}/${encodeURIComponent(fileName)}`
    );
    this.diffProvider.setContent(previewUri, proposedText);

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

    if (choice === 'Zastosuj zmianę') {
      const fullRange = new vscode.Range(
        originalDoc.positionAt(0),
        originalDoc.positionAt(originalText.length)
      );
      const edit = new vscode.WorkspaceEdit();
      edit.replace(originalDoc.uri, fullRange, proposedText);
      await vscode.workspace.applyEdit(edit);
      await vscode.window.showTextDocument(originalDoc, ed.viewColumn);
    }
  }

  private async captureQuickBlenderSnapshot(): Promise<void> {
    this.panel?.webview.postMessage({
      type: 'toast',
      level: 'info',
      text: 'Renderuję podgląd z Blendera przez render_viewport_to_path (0 tokenów)...',
    });
    try {
      const renderDir = path.join(
        this.context.globalStorageUri.fsPath,
        'renders'
      );
      fs.mkdirSync(renderDir, { recursive: true });
      const outPath = path.join(renderDir, `blender-preview-${Date.now()}.png`);

      const res = await this.mcpManager.callDirectTool(
        'blender',
        'render_viewport_to_path',
        { output_path: outPath }
      );

      const images = [...res.images];
      if (images.length === 0 && fs.existsSync(outPath)) {
        const loaded = loadLocalImageAsAttachment(outPath);
        if (loaded) images.push(loaded);
      }

      if (images.length === 0) {
        this.panel?.webview.postMessage({
          type: 'toast',
          level: 'warn',
          text: res.text || 'Blender nie zapisał obrazu podglądu.',
        });
        return;
      }
      const session = this.storage.getActiveSession();
      session.messages.push({
        id: `msg-${Date.now()}`,
        role: 'user',
        content: 'Aktualny render podglądu z Blendera (pobrany ręcznie przyciskiem).',
        images,
        timestamp: Date.now(),
      });
      session.updatedAt = Date.now();
      this.storage.save();
      await this.postState();
    } catch (err: any) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'error',
        text: `Błąd podglądu Blendera: ${err?.message || err}`,
      });
    }
  }

  private async exportActiveSessionToMarkdown(): Promise<void> {
    const session = this.storage.getActiveSession();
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

  private async saveSessionToObsidian(
    folder: string,
    title: string,
    mode: 'summary' | 'full',
    tagsRaw: string
  ): Promise<void> {
    const cleanDir = folder.trim();
    if (!cleanDir) {
      throw new Error('Podaj ścieżkę folderu w vaultcie Obsidiana.');
    }
    this.storage.setObsidianExportDir(cleanDir);
    fs.mkdirSync(cleanDir, { recursive: true });

    const session = this.storage.getActiveSession();
    const safeTitle = (title.trim() || session.title || 'Notatka z Blok-Chat')
      .replace(/[<>:"/\\|?*]/g, '')
      .trim()
      .slice(0, 80);
    const filePath = path.join(cleanDir, `${safeTitle}.md`);
    const today = new Date().toISOString().slice(0, 10);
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
    if (mode === 'summary' && session.messages.length > 0 && !this.isGenerating) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'info',
        text: 'Generuję zwięzłą notatkę do Obsidiana...',
      });
      const { provider, model } = this.storage.resolveModelAndProvider(
        session.modelKey
      );
      const apiKey = await this.storage.getProviderApiKey(provider);
      const transcript = session.messages
        .map((m) => `[${m.role.toUpperCase()}]: ${m.content}`)
        .join('\n\n')
        .slice(0, 32_000);

      const res = await streamLlmTurn({
        provider,
        model,
        sampling: this.storage.getSampling(),
        apiKey,
        systemPrompt:
          'Zamień poniższą rozmowę na zwięzłą, konkretną notatkę Markdown po polsku do Obsidiana. Zacznij od callouta `> [!abstract] W skrócie`, następnie użyj nagłówków od `##` (`## Najważniejsze`, szczegóły/decyzje/komendy w backtickach) i na końcu `## Powiązane` z `[[Projekty]]`. Nie dodawaj YAML frontmattera (dodamy go automatycznie) ani żadnych kluczy API/haseł.',
        turns: [{ role: 'user', content: transcript }],
        tools: [],
        signal: AbortSignal.timeout(90_000),
        callbacks: { onThinkingDelta: () => {}, onTextDelta: () => {} },
      });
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
    await this.postState();
    this.panel?.webview.postMessage({
      type: 'toast',
      level: 'info',
      text: `Zapisano w Obsidianie: ${safeTitle}.md`,
    });
    const choice = await vscode.window.showInformationMessage(
      `Zapisano notatkę w Obsidianie: ${safeTitle}.md`,
      'Otwórz plik'
    );
    if (choice === 'Otwórz plik') {
      await openWorkspaceFileInEditor(filePath);
    }
  }

  private async compactActiveSession(): Promise<void> {
    if (this.isGenerating) return;
    const session = this.storage.getActiveSession();
    if (session.messages.length < 2) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'info',
        text: 'Rozmowa jest jeszcze zbyt krótka do kompresji.',
      });
      return;
    }

    const { provider, model } = this.storage.resolveModelAndProvider(
      session.modelKey
    );
    const apiKey = await this.storage.getProviderApiKey(provider);

    this.isGenerating = true;
    this.abortController = new AbortController();
    await this.postState();

    try {
      const transcript = session.messages
        .map(
          (m) =>
            `[${m.role.toUpperCase()}]: ${m.content}${
              m.toolCalls?.length
                ? `\n(Narzędzia: ${m.toolCalls.map((t) => t.toolName).join(', ')})`
                : ''
            }`
        )
        .join('\n\n');

      const res = await streamLlmTurn({
        provider,
        model,
        sampling: this.storage.getSampling(),
        apiKey,
        systemPrompt:
          'Streść poniższą rozmowę technicznie i zwięźle po polsku, zachowując wszystkie kluczowe decyzje, ścieżki plików, nazwy obiektów, stan kodu/sceny i otwarte zadania. Bez wstępów.',
        turns: [{ role: 'user', content: transcript }],
        tools: [],
        signal: this.abortController.signal,
        callbacks: {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
        },
      });

      const now = Date.now();
      const compactCost = estimateCostUsd(
        model,
        res.inputTokens,
        res.outputTokens
      );
      this.storage.recordUsage(
        {
          timestamp: now,
          providerId: provider.id,
          modelKey: model.key,
          modelId: model.id,
          modelName: model.name,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          totalTokens: res.inputTokens + res.outputTokens,
          costUsd: compactCost,
        },
        res.rateLimit
      );

      session.messages = [
        {
          id: `compact-${now}`,
          role: 'assistant',
          content: `**Skompresowane podsumowanie poprzedniej rozmowy:**\n\n${res.text.trim()}`,
          stats: {
            inputTokens: res.inputTokens,
            outputTokens: res.outputTokens,
            totalTokens: res.inputTokens + res.outputTokens,
            estimated: res.estimatedUsage,
            totalMs: res.totalMs,
            costUsd: compactCost,
            modelName: model.name,
          },
          timestamp: now,
        },
      ];
      session.updatedAt = now;
      this.storage.save();
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'info',
        text: 'Rozmowa skompresowana — kontekst zwolniony.',
      });
    } catch (err: any) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'error',
        text: `Błąd kompresji: ${err?.message || err}`,
      });
    } finally {
      this.isGenerating = false;
      this.liveStatus = null;
      this.pendingApproval = null;
      this.approvalResolver = null;
      this.abortController = null;
      await this.postState();
    }
  }

  private async handleEditAndResend(
    messageId: string,
    newText: string
  ): Promise<void> {
    if (this.isGenerating) {
      this.abortController?.abort();
    }
    const session = this.storage.getActiveSession();
    const idx = session.messages.findIndex((m) => m.id === messageId);
    if (idx === -1) return;
    const orig = session.messages[idx];
    session.messages = session.messages.slice(0, idx);
    this.storage.save();
    await this.runUserMessage(
      newText,
      orig.images || [],
      orig.attachments || []
    );
  }

  private async handleRegenerate(assistantMessageId: string): Promise<void> {
    if (this.isGenerating) {
      this.abortController?.abort();
    }
    const session = this.storage.getActiveSession();
    const idx = session.messages.findIndex((m) => m.id === assistantMessageId);
    if (idx <= 0) return;
    session.messages = session.messages.slice(0, idx);
    this.storage.save();
    await this.generateAssistantResponse(session);
  }

  private async runUserMessage(
    text: string,
    images: ImageAttachment[],
    attachments: ContextAttachment[]
  ): Promise<void> {
    if (this.isGenerating) return;
    const trimmed = text.trim();
    if (!trimmed && images.length === 0 && attachments.length === 0) return;

    if (trimmed === '/compact') {
      await this.compactActiveSession();
      return;
    }
    if (trimmed === '/clear') {
      this.storage.createSession();
      await this.postState();
      return;
    }

    const session = this.storage.getActiveSession();
    const now = Date.now();
    const userMsg: ChatMessage = {
      id: `user-${now}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: trimmed,
      images: images.length > 0 ? images : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: now,
    };

    if (session.messages.length === 0) {
      if (trimmed) {
        session.title = trimmed.replace(/\s+/g, ' ').slice(0, 48);
      } else if (attachments.length > 0) {
        session.title = `Plik: ${attachments[0].label}`.slice(0, 48);
      } else if (images.length > 0) {
        session.title = `Obraz: ${images[0].name}`.slice(0, 48);
      }
    }

    session.messages.push(userMsg);
    session.updatedAt = now;
    this.storage.save();

    await this.generateAssistantResponse(session);
  }

  private formatUserTurnText(msg: ChatMessage): string {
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

  private buildConversationTurns(session: ChatSession): LlmConversationTurn[] {
    const rawTurns: LlmConversationTurn[] = [];
    for (const m of session.messages) {
      if (m.role === 'user') {
        const text = this.formatUserTurnText(m);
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
          for (let i = 0; i < m.toolCalls.length; i++) {
            const tc = m.toolCalls[i];
            const outText =
              tc.status === 'error' || tc.status === 'rejected'
                ? `ERROR: ${tc.error || 'failed'}`
                : (tc.resultText || 'ok').slice(0, 1500);
            rawTurns.push({
              role: 'tool',
              toolCallId: tc.id || `hist_${m.id}_${i}`,
              toolName: tc.qualifiedName || tc.toolName,
              content: outText,
            });
          }
        }
        if (hasText) {
          rawTurns.push({ role: 'assistant', content: m.content });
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

  private async generateAssistantResponse(session: ChatSession): Promise<void> {
    const { provider, model } = this.storage.resolveModelAndProvider(
      session.modelKey
    );
    const apiKey = await this.storage.getProviderApiKey(provider);
    const sampling = this.storage.getSampling();
    const systemPrompt =
      session.customSystemPrompt !== undefined
        ? session.customSystemPrompt
        : this.storage.getDefaultSystemPrompt();

    const enabledConfigs = this.storage
      .getMcpConfigs()
      .filter((c) => c.enabled);
    for (const cfg of enabledConfigs) {
      const st = this.mcpManager.getStates().find((s) => s.id === cfg.id);
      if (!st || st.status === 'disconnected') {
        await this.mcpManager.connectServer(cfg);
      }
    }

    const activeTools = [
      ...this.mcpManager.getActiveTools(),
      ...(this.storage.getWorkspaceToolsEnabled() ? getWorkspaceTools() : []),
    ];
    const hasBlenderMcp = activeTools.some((t) => t.serverId === 'blender');
    const rulesInfo = this.storage.getAutoLoadProjectRules()
      ? loadProjectRulesFile()
      : null;
    const promptParts = [systemPrompt];
    if (rulesInfo) {
      promptParts.push(
        `[Zasady projektu z pliku ${rulesInfo.fileName}]:\n${rulesInfo.content}`
      );
    }
    if (activeTools.length > 0) {
      promptParts.push(
        `[Styl pracy z narzędziami]: Podczas pracy wielokrokowej przed wywołaniem narzędzia lub przejściem do kolejnego etapu napisz jedno krótkie, naturalne zdanie po polsku co teraz robisz (np. "Sprawdzam strukturę projektu...", "Przechodzę do edycji pliku...", "Renderuję podgląd, żeby sprawdzić efekt...").`
      );
    }
    if (hasBlenderMcp) {
      promptParts.push(
        `[Blender MCP]: Do podglądu sceny zawsze używaj render_viewport_to_path lub render_thumbnail_to_path (z unikalną ścieżką .png) zamiast get_screenshot_of_window_as_image/get_screenshot_of_area_as_image, ponieważ przechwytywanie okna daje czarny obraz, gdy Blender jest w tle lub zminimalizowany.`
      );
    }
    const effectiveSystemPrompt = promptParts.filter(Boolean).join('\n\n');
    const maxIterations =
      vscode.workspace
        .getConfiguration('blokChat')
        .get<number>('maxToolIterations') || 15;

    const assistantMsg: ChatMessage = {
      id: `asst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'assistant',
      content: '',
      thinking: '',
      thinkingMs: 0,
      toolCalls: [],
      activityLog: [],
      images: [],
      timestamp: Date.now(),
    };

    const turns = this.buildConversationTurns(session);
    session.messages.push(assistantMsg);
    session.updatedAt = Date.now();
    this.storage.save();

    this.isGenerating = true;
    this.abortController = new AbortController();
    await this.postState();

    const overallStart = Date.now();
    const finishRunningActivities = (finalStatus: 'done' | 'error' = 'done') => {
      const now = Date.now();
      for (const act of assistantMsg.activityLog || []) {
        if (act.status === 'running') {
          act.status = finalStatus;
          act.durationMs = Math.max(1, now - act.startedAt);
        }
      }
    };

    const emitActivity = () => {
      this.panel?.webview.postMessage({
        type: 'activityUpdate',
        messageId: assistantMsg.id,
        activityLog: assistantMsg.activityLog,
        toolCalls: assistantMsg.toolCalls,
        images: assistantMsg.images,
        liveStatus: this.liveStatus,
      });
    };

    const pushActivity = (
      text: string,
      phase: ActivityStep['phase'],
      stepNum: number,
      opts?: { toolCallId?: string; status?: ActivityStep['status']; replaceConnecting?: boolean }
    ): ActivityStep => {
      const now = Date.now();
      const log = assistantMsg.activityLog!;
      const last = log[log.length - 1];

      // Replace transient "connecting" row in-place when actual thinking/writing begins
      if (
        opts?.replaceConnecting &&
        last &&
        last.phase === 'connecting' &&
        last.status === 'running'
      ) {
        last.text = text;
        last.phase = phase;
        last.step = stepNum;
        if (opts.toolCallId) last.toolCallId = opts.toolCallId;
        this.liveStatus = {
          messageId: assistantMsg.id,
          text,
          phase: phase === 'note' ? 'writing' : phase,
          step: stepNum,
          startedAt: last.startedAt,
        };
        emitActivity();
        return last;
      }

      if (opts?.status !== 'done') {
        finishRunningActivities('done');
      }

      const entry: ActivityStep = {
        id: `act-${now}-${Math.random().toString(36).slice(2, 6)}`,
        step: stepNum,
        text,
        phase,
        status: opts?.status || 'running',
        startedAt: now,
        durationMs: opts?.status === 'done' ? 0 : undefined,
        toolCallId: opts?.toolCallId,
      };
      log.push(entry);

      if (entry.status === 'running') {
        this.liveStatus = {
          messageId: assistantMsg.id,
          text,
          phase: phase === 'note' ? 'writing' : phase,
          step: stepNum,
          startedAt: now,
        };
      }
      emitActivity();
      return entry;
    };

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let firstTtftMs: number | undefined;
    let anyEstimated = false;
    let totalThinkingMs = 0;
    let totalGenerationMs = 0;

    try {
      for (let iter = 0; iter < maxIterations; iter++) {
        if (this.abortController.signal.aborted) break;

        if (iter > 0 && assistantMsg.thinking) {
          assistantMsg.thinking += '\n\n---\n\n';
        }
        if (iter > 0 && assistantMsg.content) {
          assistantMsg.content += '\n\n';
        }

        const stepNum = iter + 1;
        pushActivity(
          iter === 0
            ? `Łączę się z ${model.name}...`
            : `Analizuję wyniki i planuję kolejny krok...`,
          'connecting',
          stepNum
        );

        let notifiedThink = false;
        let notifiedWrite = false;
        let iterText = '';

        const res = await streamLlmTurn({
          provider,
          model,
          sampling,
          apiKey,
          systemPrompt: effectiveSystemPrompt,
          turns,
          tools: activeTools,
          signal: this.abortController.signal,
          callbacks: {
            onThinkingDelta: (delta) => {
              if (!notifiedThink) {
                notifiedThink = true;
                pushActivity(
                  iter === 0
                    ? 'Analizuję zadanie i planuję kroki...'
                    : 'Analizuję wyniki narzędzi i planuję dalsze działanie...',
                  'thinking',
                  stepNum,
                  { replaceConnecting: true }
                );
              }
              assistantMsg.thinking = (assistantMsg.thinking || '') + delta;
              this.panel?.webview.postMessage({
                type: 'streamDelta',
                messageId: assistantMsg.id,
                thinkingDelta: delta,
              });
            },
            onTextDelta: (delta) => {
              if (!notifiedWrite) {
                notifiedWrite = true;
                pushActivity(
                  'Piszę odpowiedź...',
                  'writing',
                  stepNum,
                  { replaceConnecting: true }
                );
              }
              iterText += delta;
              assistantMsg.content += delta;
              this.panel?.webview.postMessage({
                type: 'streamDelta',
                messageId: assistantMsg.id,
                textDelta: delta,
              });
            },
          },
        });

        totalInputTokens += res.inputTokens;
        totalOutputTokens += res.outputTokens;
        totalThinkingMs += res.thinkingMs;
        totalGenerationMs += res.totalMs;
        if (firstTtftMs === undefined && res.ttftMs !== undefined) {
          firstTtftMs = res.ttftMs;
        }
        if (res.estimatedUsage) anyEstimated = true;

        this.storage.recordUsage(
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

        if (res.toolCalls.length === 0) {
          finishRunningActivities('done');
          emitActivity();
          break;
        }

        // If the model wrote an intermediate status/narration message before calling tools,
        // log it cleanly into the chronological step feed so it's visible right above the tool calls!
        const cleanNote = iterText.trim().replace(/\s+/g, ' ');
        if (cleanNote) {
          finishRunningActivities('done');
          // Remove redundant "Piszę odpowiedź..." entry if we're replacing it with the actual note
          const log = assistantMsg.activityLog!;
          if (log.length > 0 && log[log.length - 1].phase === 'writing') {
            log.pop();
          }
          pushActivity(
            cleanNote.slice(0, 220) + (cleanNote.length > 220 ? '…' : ''),
            'note',
            stepNum,
            { status: 'done' }
          );
        }

        turns.push({
          role: 'assistant',
          content: res.text,
          toolCalls: res.toolCalls,
        });

        for (const tc of res.toolCalls) {
          if (this.abortController.signal.aborted) break;

          const tcStart = Date.now();
          const isWs = isWorkspaceTool(tc.name);
          const record: ToolCallRecord = {
            id: tc.id,
            serverId: isWs
              ? 'workspace'
              : tc.name.includes('__')
                ? tc.name.split('__')[0]
                : 'mcp',
            toolName: tc.name.includes('__')
              ? tc.name.split('__').slice(1).join('__')
              : tc.name,
            qualifiedName: tc.name,
            args: tc.args,
            status: 'running',
          };
          assistantMsg.toolCalls!.push(record);

          let toolActivity: ActivityStep | null = null;
          if (requiresApproval(this.storage.getPermissionMode(), tc.name)) {
            record.status = 'awaiting_approval';
            toolActivity = pushActivity(
              `Czekam na Twoje potwierdzenie: ${record.toolName}`,
              'approval',
              stepNum,
              { toolCallId: tc.id }
            );
            this.pendingApproval = buildPendingApproval(
              tc.id,
              tc.name,
              tc.args
            );
            emitActivity();
            await this.postState();

            const decision = await this.waitForApproval(
              this.abortController.signal
            );
            this.pendingApproval = null;

            if (!decision.approved) {
              record.status = 'rejected';
              record.error =
                decision.reason || 'Odrzucone przez użytkownika.';
              record.durationMs = Date.now() - tcStart;
              if (toolActivity) {
                toolActivity.status = 'error';
                toolActivity.text = `Odrzucono: ${record.toolName}`;
                toolActivity.durationMs = record.durationMs;
              }
              turns.push({
                role: 'tool',
                toolCallId: tc.id,
                toolName: tc.name,
                content: `USER_REJECTED: Użytkownik nie zezwolił na wywołanie narzędzia ${tc.name}. ${decision.reason || 'Zapytaj użytkownika lub dostosuj podejście.'}`,
              });
              emitActivity();
              await this.postState();
              continue;
            }
          }

          record.status = 'running';
          const toolLabel = describeLiveToolStatus(tc.name, tc.args);
          if (toolActivity) {
            toolActivity.text = toolLabel;
            toolActivity.phase = 'tool';
            toolActivity.status = 'running';
            toolActivity.startedAt = Date.now();
            this.liveStatus = {
              messageId: assistantMsg.id,
              text: toolLabel,
              phase: 'tool',
              step: stepNum,
              startedAt: toolActivity.startedAt,
            };
            emitActivity();
          } else {
            toolActivity = pushActivity(toolLabel, 'tool', stepNum, {
              toolCallId: tc.id,
            });
          }

          try {
            if (isWs) {
              // Capture file checkpoint before any mutating workspace tool modifies disk
              if (
                tc.name === 'ws__write_file' ||
                tc.name === 'ws__edit_file' ||
                tc.name === 'ws__delete_file'
              ) {
                const targetPath = String(tc.args?.path || '');
                const snap = targetPath
                  ? snapshotFileForCheckpoint(targetPath)
                  : null;
                if (snap) {
                  if (!assistantMsg.checkpoint) assistantMsg.checkpoint = [];
                  if (
                    !assistantMsg.checkpoint.some(
                      (c) => c.absPath === snap.absPath
                    )
                  ) {
                    assistantMsg.checkpoint.push(snap);
                  }
                }
              }
              const wsRes = await executeWorkspaceTool(
                tc.name,
                tc.args,
                this.abortController.signal
              );
              record.status = wsRes.isError ? 'error' : 'done';
              record.resultText = wsRes.text;
              record.durationMs = Date.now() - tcStart;
              turns.push({
                role: 'tool',
                toolCallId: tc.id,
                toolName: tc.name,
                content: wsRes.text,
              });
            } else {
              const toolResult = await this.mcpManager.callQualifiedTool(
                tc.name,
                tc.args,
                this.abortController.signal
              );
              record.serverId = toolResult.serverId;
              record.toolName = toolResult.toolName;
              record.status = toolResult.isError ? 'error' : 'done';
              record.resultText = toolResult.text;
              record.images = toolResult.images;
              record.durationMs = Date.now() - tcStart;

              if (toolResult.images.length > 0) {
                assistantMsg.images!.push(...toolResult.images);
              }

              turns.push({
                role: 'tool',
                toolCallId: tc.id,
                toolName: tc.name,
                content: toolResult.text,
                images: toolResult.images,
              });
            }
          } catch (toolErr: any) {
            const errMsg = toolErr?.message || String(toolErr);
            record.status = 'error';
            record.error = errMsg;
            record.durationMs = Date.now() - tcStart;
            turns.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: `ERROR: ${errMsg}`,
            });
          }

          if (toolActivity) {
            toolActivity.status = record.status === 'error' ? 'error' : 'done';
            toolActivity.durationMs = record.durationMs;
          }
          emitActivity();
        }
      }
    } catch (err: any) {
      finishRunningActivities('error');
      if (err?.name === 'AbortError' || this.abortController?.signal.aborted) {
        assistantMsg.content += assistantMsg.content
          ? '\n\n*(Zatrzymano)*'
          : '*(Zatrzymano)*';
      } else {
        assistantMsg.error = err?.message || String(err);
      }
    } finally {
      const totalElapsed = Date.now() - overallStart;
      const genSeconds = Math.max(0.05, totalGenerationMs / 1000);
      assistantMsg.thinkingMs = totalThinkingMs;
      if (!assistantMsg.thinking) assistantMsg.thinking = undefined;
      finishRunningActivities('done');
      if (assistantMsg.activityLog && assistantMsg.activityLog.length === 0) {
        assistantMsg.activityLog = undefined;
      }
      if (assistantMsg.toolCalls && assistantMsg.toolCalls.length === 0) {
        assistantMsg.toolCalls = undefined;
      }
      if (assistantMsg.images && assistantMsg.images.length === 0) {
        assistantMsg.images = undefined;
      }
      assistantMsg.stats = {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        estimated: anyEstimated,
        ttftMs: firstTtftMs,
        totalMs: totalElapsed,
        tokensPerSecond:
          totalOutputTokens > 0
            ? Number((totalOutputTokens / genSeconds).toFixed(1))
            : undefined,
        costUsd: estimateCostUsd(model, totalInputTokens, totalOutputTokens),
        modelName: model.name,
      };
      session.updatedAt = Date.now();
      this.storage.save();
      this.isGenerating = false;
      this.liveStatus = null;
      this.pendingApproval = null;
      this.approvalResolver = null;
      this.abortController = null;
      await this.postState();
    }
  }

  private waitForApproval(
    signal: AbortSignal
  ): Promise<{ approved: boolean; reason?: string }> {
    return new Promise((resolve) => {
      const onAbort = () => {
        this.approvalResolver = null;
        resolve({ approved: false, reason: 'Zatrzymano generowanie.' });
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      this.approvalResolver = (decision) => {
        signal.removeEventListener('abort', onAbort);
        resolve(decision);
      };
    });
  }

  private getHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.js')
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'webview.css')
    );
    const iconUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.png')
    );
    const appVersion = String(
      this.context.extension.packageJSON?.version || ''
    );
    const nonce = getNonce();

    return `<!DOCTYPE html>
<html lang="pl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource};" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>Blok-Chat</title>
</head>
<body>
  <div id="app" data-icon-uri="${iconUri}" data-version="${appVersion}"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.abortController?.abort();
    this.panel?.dispose();
  }
}

function describeLiveToolStatus(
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
      const cmd = String(args?.command || '').trim().split(/\r?\n/)[0].slice(0, 56);
      return cmd
        ? `Uruchamiam w terminalu: ${cmd}...`
        : 'Wykonuję komendę w terminalu...';
    }
  }

  if (server === 'blender') {
    if (short === 'execute_blender_code') return 'Wykonuję skrypt w Blenderze...';
    if (short === 'render_viewport_to_path' || short === 'render_thumbnail_to_path') {
      return 'Renderuję podgląd sceny w Blenderze...';
    }
    if (short === 'get_objects_summary' || short === 'get_object_detail_summary') {
      return 'Sprawdzam obiekty na scenie w Blenderze...';
    }
    return `Czekam aż Blender zakończy (${short})...`;
  }

  return `Czekam na odpowiedź z ${server} (${short})...`;
}

function getNonce(): string {
  const chars =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}
