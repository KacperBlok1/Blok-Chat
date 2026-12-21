import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  buildCompactionSystemPrompt,
  buildCompactionTranscript,
  estimateSingleMessageTokens,
  getActiveMessagesWindow,
  planCompactionSplit,
} from './compaction';
import {
  buildConversationTurns,
  computeSessionContextTokens,
  describeLiveToolStatus,
} from './conversationTurns';
import {
  BLENDER_ESSENTIAL_TOOLS,
  estimateCostUsd,
  estimateTokens,
  readClineMcpConfigs,
} from './defaults';
import { getBuiltInMcpPresets } from './sharedConstants';
import { PrismDiffProvider } from './diffProvider';
import {
  exportSessionToMarkdown,
  insertCodeIntoEditor,
  previewAndApplyCodeDiff,
  saveSessionToObsidianFile,
} from './exporters';
import {
  fetchProviderLatestModels,
  streamLlmTurn,
} from './llmProviders';
import { loadLocalImageAsAttachment, McpManager } from './mcpManager';
import { PrismStorage } from './storage';
import { SttManager } from './sttManager';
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
  SttSettings,
  ToolCallRecord,
} from './types';
import {
  buildPendingApproval,
  executeWorkspaceTool,
  findWorkspaceMentions,
  getWorkspaceTools,
  getWorkspaceToolsTokenOverhead,
  isWorkspaceTool,
  loadProjectRulesFile,
  openWorkspaceFileInEditor,
  requiresApproval,
  resolveWorkspaceMentionAttachment,
  revertCheckpointEntries,
  snapshotFileForCheckpoint,
} from './workspaceTools';

export class PrismChatController {
  private panel: vscode.WebviewPanel | undefined;
  private lastCodeEditor: vscode.TextEditor | undefined;
  private abortController: AbortController | null = null;
  private activeGenerationPromise: Promise<void> | null = null;
  private isGenerating = false;
  private webviewReady = false;
  private pendingAttachmentsBeforeReady: ContextAttachment[] = [];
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
    private readonly diffProvider: PrismDiffProvider,
    private readonly sttManager: SttManager
  ) {
    this.lastCodeEditor = vscode.window.activeTextEditor;

    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed && ed.document.uri.scheme !== PrismDiffProvider.scheme) {
          this.lastCodeEditor = ed;
          void this.postEditorInfo();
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

    this.sttManager.setOnStatusChange((sttStatus) => {
      this.panel?.webview.postMessage({ type: 'sttStatus', sttStatus });
    });

    this.mcpManager.syncConfigs(this.storage.getMcpConfigs());
  }

  async toggleVoice(): Promise<void> {
    if (!this.panel) {
      this.open(false);
    }
    const curState = this.sttManager.getStatus().state;
    try {
      if (curState === 'idle') {
        await this.sttManager.startRecording();
      } else if (curState === 'recording') {
        const settings = this.storage.getSttSettings();
        const text = await this.sttManager.stopAndTranscribe(settings);
        if (text) {
          this.panel?.webview.postMessage({
            type: 'sttTranscript',
            text,
            autoSend: settings.autoSend,
          });
        } else if (!this.sttManager.wasCancelled()) {
          this.panel?.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: 'Nie wykryto mowy w nagraniu.',
          });
        }
      } else if (curState === 'transcribing') {
        this.sttManager.cancel();
        this.panel?.webview.postMessage({
          type: 'toast',
          level: 'info',
          text: 'Anulowano transkrypcję.',
        });
      }
    } catch (err: any) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'error',
        text: err?.message || String(err),
      });
    }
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

    this.webviewReady = false;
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
          vscode.Uri.file(this.storage.getMediaDir()),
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
      this.webviewReady = false;
    });

    this.panel.webview.onDidReceiveMessage((msg) => {
      void this.handleMessage(msg);
    });
  }

  private enqueueOrPostAttachment(att: ContextAttachment): void {
    if (this.panel && this.webviewReady) {
      this.panel.webview.postMessage({
        type: 'addAttachment',
        attachment: att,
      });
    } else {
      this.pendingAttachmentsBeforeReady.push(att);
    }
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
    this.enqueueOrPostAttachment(att);
  }

  attachActiveFileToChat(openBeside = true): void {
    const ed = this.getTargetEditor();
    if (!ed) {
      vscode.window.showInformationMessage('Brak aktywnego pliku w edytorze.');
      return;
    }
    const att = this.buildFileAttachment(ed);
    this.open(openBeside);
    this.enqueueOrPostAttachment(att);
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
    this.enqueueOrPostAttachment(att);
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

  private toWebviewImage(
    webview: vscode.Webview,
    img: ImageAttachment
  ): ImageAttachment {
    const mediaFile = this.storage.ensureImageExternalized(img);
    if (mediaFile) {
      const mediaPath = path.join(this.storage.getMediaDir(), mediaFile);
      const uri = webview
        .asWebviewUri(vscode.Uri.file(mediaPath))
        .toString();
      return {
        ...img,
        mediaFile,
        dataUrl: uri,
      };
    }
    return img;
  }

  private toWebviewSession(
    webview: vscode.Webview,
    session: ChatSession
  ): ChatSession {
    return {
      ...session,
      messages: session.messages.map((m) => ({
        ...m,
        images: m.images?.map((img) => this.toWebviewImage(webview, img)),
        // Strip duplicate heavy base64 images from toolCalls in UI snapshot (gallery renders m.images)
        toolCalls: m.toolCalls?.map((tc) =>
          tc.images ? { ...tc, images: undefined } : tc
        ),
      })),
    };
  }

  private async postState(): Promise<void> {
    if (!this.panel) return;
    const activeSession = this.storage.getActiveSession();
    const providers = await this.storage.getProvidersWithKeyStatus();
    const rulesInfo = loadProjectRulesFile();
    const webviewSession = this.toWebviewSession(
      this.panel.webview,
      activeSession
    );
    const snapshot: StateSnapshot = {
      sessions: this.storage.listSessionSummaries().map((s) => ({
        id: s.id,
        title: s.title,
        updatedAt: s.updatedAt,
        messageCount: s.messageCount,
      })),
      activeSession: webviewSession,
      providers,
      availableModels: this.storage.getAvailableModels(),
      sampling: this.storage.getSampling(),
      defaultSystemPrompt: this.storage.getDefaultSystemPrompt(),
      mcpConfigs: this.storage.getMcpConfigs(),
      mcpStates: this.mcpManager.getStates(),
      activeContextTokens: computeSessionContextTokens({
        session: activeSession,
        storage: this.storage,
        mcpManager: this.mcpManager,
        preloadedRules: rulesInfo,
      }),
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
      sttSettings: this.storage.getSttSettings(),
      sttStatus: this.sttManager.getStatus(),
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
        const preservedCustom = provider.models.filter(
          (m) => m.isCustom && !models.some((fetched) => fetched.id === m.id)
        );
        const mergedModels = [...preservedCustom, ...models];
        this.storage.updateProvider(providerId, {
          models: mergedModels,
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
          this.webviewReady = true;
          await this.postState();
          while (this.pendingAttachmentsBeforeReady.length > 0) {
            const att = this.pendingAttachmentsBeforeReady.shift()!;
            this.panel?.webview.postMessage({
              type: 'addAttachment',
              attachment: att,
            });
          }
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
            typeof msg.approvalId !== 'string' ||
            !msg.approvalId ||
            msg.approvalId !== this.pendingApproval.id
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
          await this.cancelActiveGenerationAndWait();
          this.storage.createSession();
          await this.postState();
          break;

        case 'refreshHistory':
          await this.postState();
          break;

        case 'selectSession':
          await this.cancelActiveGenerationAndWait();
          this.storage.setActiveSession(String(msg.id));
          await this.postState();
          break;

        case 'deleteSession':
          await this.cancelActiveGenerationAndWait();
          this.storage.deleteSession(String(msg.id));
          await this.postState();
          break;

        case 'promptRenameSession': {
          const id = String(msg.id || '');
          if (!id) break;
          const summary = this.storage
            .listSessionSummaries()
            .find((s) => s.id === id);
          const nextTitle = await vscode.window.showInputBox({
            title: 'Zmień nazwę rozmowy',
            prompt: 'Podaj nową nazwę rozmowy',
            value: summary?.title || '',
            ignoreFocusOut: true,
          });
          if (nextTitle !== undefined && nextTitle.trim()) {
            this.storage.renameSession(id, nextTitle.trim());
            await this.postState();
          }
          break;
        }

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

        case 'clearProviderApiKey': {
          const id = String(msg.id) as ProviderVendor;
          const provider = this.storage.getProvider(id);
          await this.storage.setProviderApiKey(id, '');
          await this.postState();
          this.panel?.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: `Usunięto zapisany klucz API (${provider.vendorLabel}).`,
          });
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
          if (msg.clear || msg.prompt === null) {
            s.customSystemPrompt = undefined;
          } else {
            const val = String(msg.prompt ?? '').trim();
            s.customSystemPrompt = val ? val : undefined;
          }
          s.updatedAt = Date.now();
          this.storage.save();
          await this.postState();
          break;
        }

        case 'setDefaultSystemPrompt': {
          const prompt = String(msg.prompt ?? '');
          this.storage.setDefaultSystemPrompt(prompt);
          await this.postState();
          break;
        }

        case 'continueAfterMaxSteps': {
          if (this.isGenerating) break;
          const s = this.storage.getActiveSession();
          const target = s.messages.find((m) => m.id === msg.messageId);
          if (target) {
            target.reachedMaxSteps = undefined;
            this.storage.save();
          }
          await this.runUserMessage(
            'Kontynuuj dokładnie od miejsca, w którym się zatrzymałeś i dokończ zadanie.',
            [],
            []
          );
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
          const configs = this.storage.getMcpConfigs();
          const cfg = configs.find((c) => c.id === msg.id);
          if (cfg) {
            cfg.enabled = true;
            this.storage.setMcpConfigs(configs);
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

        case 'applyMcpPreset': {
          const serverId = String(msg.id || '');
          const presetId = String(msg.presetId || '');
          const configs = this.storage.getMcpConfigs();
          const target = configs.find((c) => c.id === serverId);
          if (!target || !presetId) break;
          const st = this.mcpManager
            .getStates()
            .find((s) => s.id === serverId);
          const availableToolNames = (st?.tools || []).map((t) => t.name);
          const allPresets = [
            ...getBuiltInMcpPresets(serverId, availableToolNames),
            ...(target.presets || []),
          ];
          const found = allPresets.find((p) => p.id === presetId);
          if (found) {
            target.enabledTools = [...found.tools];
            this.storage.setMcpConfigs(configs);
            this.mcpManager.syncConfigs(configs);
            await this.postState();
          }
          break;
        }

        case 'promptSaveMcpPreset': {
          const serverId = String(msg.id || '');
          const configs = this.storage.getMcpConfigs();
          const target = configs.find((c) => c.id === serverId);
          if (!target) break;
          const st = this.mcpManager
            .getStates()
            .find((s) => s.id === serverId);
          const allServerTools = (st?.tools || []).map((t) => t.name);
          const selectedTools =
            target.enabledTools === null || target.enabledTools === undefined
              ? allServerTools
              : target.enabledTools;
          if (selectedTools.length === 0) {
            this.panel?.webview.postMessage({
              type: 'toast',
              level: 'warn',
              text: 'Zaznacz przynajmniej jedno narzędzie MCP przed zapisaniem presetu.',
            });
            break;
          }
          const name = await vscode.window.showInputBox({
            title: `Zapisz preset narzędzi MCP (${serverId})`,
            prompt: `Podaj nazwę presetu dla ${selectedTools.length} wybranych narzędzi`,
            placeHolder: 'np. Rigging, Luau UI, Animacja',
            ignoreFocusOut: true,
          });
          if (!name || !name.trim()) break;
          const cleanName = name.trim().slice(0, 36);
          const presets = Array.isArray(target.presets)
            ? [...target.presets]
            : [];
          const existingIdx = presets.findIndex(
            (p) => p.name.toLowerCase() === cleanName.toLowerCase()
          );
          const nextEntry = {
            id:
              existingIdx >= 0
                ? presets[existingIdx].id
                : `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: cleanName,
            tools: [...selectedTools],
          };
          if (existingIdx >= 0) presets[existingIdx] = nextEntry;
          else presets.push(nextEntry);
          target.presets = presets;
          this.storage.setMcpConfigs(configs);
          await this.postState();
          this.panel?.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: `Zapisano preset "${cleanName}" (${selectedTools.length} narzędzi).`,
          });
          break;
        }

        case 'deleteMcpPreset': {
          const serverId = String(msg.id || '');
          const presetId = String(msg.presetId || '');
          const configs = this.storage.getMcpConfigs();
          const target = configs.find((c) => c.id === serverId);
          if (target && Array.isArray(target.presets)) {
            target.presets = target.presets.filter((p) => p.id !== presetId);
            this.storage.setMcpConfigs(configs);
            await this.postState();
          }
          break;
        }

        case 'saveMcpServer': {
          const cfg = msg.config as McpServerConfig;
          if (cfg && cfg.id && cfg.command) {
            if (/^(?:ws|workspace)$/i.test(cfg.id.trim())) {
              throw new Error(
                'ID serwera "ws" / "workspace" jest zarezerwowane dla wbudowanych narzędzi projektu. Wybierz inne ID.'
              );
            }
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
          await insertCodeIntoEditor(
            this.getTargetEditor(),
            String(msg.code || '')
          );
          break;

        case 'diffCode':
          await previewAndApplyCodeDiff(
            this.getTargetEditor(),
            this.diffProvider,
            String(msg.code || '')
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
          await this.compactActiveSession(
            typeof msg.focus === 'string' && msg.focus.trim()
              ? msg.focus.trim()
              : undefined
          );
          break;

        case 'updateCompactionSummary': {
          const s = this.storage.getActiveSession();
          const target = s.messages.find(
            (m) => m.id === msg.messageId && m.isCompactionSummary
          );
          if (target) {
            const nextContent = String(msg.content || '').trim();
            if (nextContent) {
              target.content = nextContent;
              if (target.compactionMeta) {
                const keptTokens = s.messages
                  .slice(s.messages.indexOf(target) + 1)
                  .reduce((sum, m) => sum + estimateSingleMessageTokens(m), 0);
                target.compactionMeta.afterTokens =
                  estimateTokens(nextContent) + keptTokens;
              }
              s.updatedAt = Date.now();
              this.storage.save();
              await this.postState();
            }
          }
          break;
        }

        case 'exportMarkdown':
          await exportSessionToMarkdown(this.storage.getActiveSession());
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
          const files = findWorkspaceMentions(query, 18);
          this.panel?.webview.postMessage({
            type: 'mentionResults',
            query,
            files,
          });
          break;
        }

        case 'attachWorkspaceFile': {
          const relPath = String(msg.path || '');
          const att = await resolveWorkspaceMentionAttachment(relPath);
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
          await saveSessionToObsidianFile({
            storage: this.storage,
            session: this.storage.getActiveSession(),
            folder: String(msg.folder || ''),
            title: String(msg.title || ''),
            mode: String(msg.mode || 'summary') as 'summary' | 'full',
            tagsRaw: String(msg.tags || 'notatka, ai'),
            isGenerating: this.isGenerating,
            postToast: (text, level = 'info') => {
              this.panel?.webview.postMessage({ type: 'toast', level, text });
            },
            refreshState: () => this.postState(),
          });
          break;
        }

        case 'toggleVoice':
          await this.toggleVoice();
          break;

        case 'cancelVoice':
          this.sttManager.cancel();
          this.panel?.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: 'Anulowano nagrywanie / transkrypcję.',
          });
          break;

        case 'saveSttSettings': {
          this.storage.setSttSettings(msg.settings as Partial<SttSettings>);
          await this.postState();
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
    const discovered = readClineMcpConfigs(true);
    if (discovered.length === 0) return 0;

    const existing = this.storage.getMcpConfigs();
    for (const next of discovered) {
      const idx = existing.findIndex((c) => c.id === next.id);
      if (idx >= 0) {
        existing[idx] = {
          ...next,
          enabled: existing[idx].enabled,
          enabledTools: existing[idx].enabledTools,
          presets: existing[idx].presets,
        };
      } else {
        existing.push(next);
      }
    }
    this.storage.setMcpConfigs(existing);
    this.mcpManager.syncConfigs(existing);
    return discovered.length;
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

      // Persist render to media/ immediately and remove temporary duplicate from renders/
      for (const img of images) {
        this.storage.ensureImageExternalized(img);
      }
      try {
        if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      } catch {
        // ignore
      }

      if (this.isGenerating) {
        // Do NOT mutate session.messages behind the actively streaming assistantMsg!
        // Attach the render to the composer draft instead.
        if (this.panel) {
          for (const img of images) {
            this.panel.webview.postMessage({
              type: 'addImageAttachment',
              image: this.toWebviewImage(this.panel.webview, img),
            });
          }
          this.panel.webview.postMessage({
            type: 'toast',
            level: 'info',
            text: 'Dodano render z Blendera do pola wiadomości (trwa generowanie odpowiedzi).',
          });
        }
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

  private async cancelActiveGenerationAndWait(): Promise<void> {
    if (this.approvalResolver) {
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      this.pendingApproval = null;
      resolve({ approved: false, reason: 'Zatrzymano generowanie.' });
    }
    this.abortController?.abort();
    if (this.activeGenerationPromise) {
      try {
        await this.activeGenerationPromise;
      } catch {
        // ignore
      }
    }
  }

  private async compactActiveSession(focusInstruction?: string): Promise<void> {
    if (this.isGenerating || this.activeGenerationPromise) return;
    const runPromise = this.doCompactActiveSession(focusInstruction);
    this.activeGenerationPromise = runPromise;
    try {
      await runPromise;
    } finally {
      if (this.activeGenerationPromise === runPromise) {
        this.activeGenerationPromise = null;
      }
    }
  }

  private async doCompactActiveSession(focusInstruction?: string): Promise<void> {
    if (this.isGenerating) return;
    const session = this.storage.getActiveSession();
    const activeWindow = getActiveMessagesWindow(session.messages);
    const nonSummaryCount = activeWindow.filter((m) => !m.isCompactionSummary).length;
    if (nonSummaryCount < 2) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'info',
        text: 'Rozmowa jest jeszcze zbyt krótka do kompresji.',
      });
      return;
    }

    const plan = planCompactionSplit(session.messages);
    if (plan.toCompact.length === 0) {
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'info',
        text: 'Brak starszych wiadomości do skompresowania.',
      });
      return;
    }

    const { provider, model } = this.storage.resolveModelAndProvider(
      session.modelKey
    );
    const apiKey = await this.storage.getProviderApiKey(provider);
    const { transcript, touchedFiles } = buildCompactionTranscript(
      plan.toCompact,
      model.contextWindow || 131072
    );

    this.isGenerating = true;
    this.abortController = new AbortController();
    this.liveStatus = {
      messageId: 'compacting',
      text: `Kompresuję pamięć sesji (${plan.toCompact.length} wiad., ${touchedFiles.length} plików)...`,
      phase: 'thinking',
      startedAt: Date.now(),
    };
    this.panel?.webview.postMessage({
      type: 'toast',
      level: 'info',
      text: `Kompresuję rozmowę (${plan.toCompact.length} wiad., ${touchedFiles.length} plików${plan.keptTail.length > 0 ? `, zachowuję ${plan.keptTail.length} ostatnich` : ''})...`,
    });
    await this.postState();

    try {
      const baseSampling = this.storage.getSampling();
      // Keep local compaction crisp, factual, and fast
      const compactSampling =
        provider.id === 'local'
          ? {
              ...baseSampling,
              temperature: Math.min(baseSampling.temperature, 0.3),
              thinkingLevel:
                baseSampling.thinkingLevel === 'off' ? ('off' as const) : ('low' as const),
            }
          : baseSampling;

      const res = await streamLlmTurn({
        provider,
        model,
        sampling: compactSampling,
        apiKey,
        systemPrompt: buildCompactionSystemPrompt(focusInstruction),
        turns: [{ role: 'user', content: transcript }],
        tools: [],
        signal: this.abortController.signal,
        callbacks: {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
        },
      });

      const summaryText = res.text.trim();
      if (!summaryText) {
        throw new Error('Model zwrócił puste podsumowanie kompresji.');
      }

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

      const keptTokens = plan.keptTail.reduce(
        (sum, m) => sum + estimateSingleMessageTokens(m),
        0
      );
      const afterTokens = estimateTokens(summaryText) + keptTokens;
      const compactedRealCount = plan.toCompact.filter(
        (m) => !m.isCompactionSummary
      ).length;

      const compactionMsg: ChatMessage = {
        id: `compact-${now}`,
        role: 'assistant',
        content: summaryText,
        isCompactionSummary: true,
        compactionMeta: {
          beforeTokens: plan.beforeTokens,
          afterTokens,
          compactedMessagesCount: compactedRealCount,
          keptRecentMessagesCount: plan.keptTail.length,
          touchedFiles,
          focusInstruction,
        },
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
      };

      // Non-destructive archival: keep old messages above the compaction boundary
      // for visual reference/copying while ONLY sending from compactionMsg onward to the LLM!
      const archivedPrefix = session.messages.slice(0, plan.splitIndexInSession);
      session.messages = [...archivedPrefix, compactionMsg, ...plan.keptTail];
      session.updatedAt = now;
      this.storage.save();

      const savedPct =
        plan.beforeTokens > 0
          ? Math.max(
              0,
              Math.round((1 - afterTokens / plan.beforeTokens) * 100)
            )
          : 0;
      this.panel?.webview.postMessage({
        type: 'toast',
        level: 'info',
        text: `Skompresowano: ~${Math.round(plan.beforeTokens / 100) / 10}k → ~${Math.round(afterTokens / 100) / 10}k tok (-${savedPct}%)${plan.keptTail.length > 0 ? ` · zachowano ${plan.keptTail.length} ostatnich wiad.` : ''}.`,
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
    await this.cancelActiveGenerationAndWait();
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
    await this.cancelActiveGenerationAndWait();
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
    const hydratedImages = this.storage.rehydrateIncomingImages(images);
    const trimmed = text.trim();
    if (!trimmed && hydratedImages.length === 0 && attachments.length === 0) {
      return;
    }

    if (trimmed === '/compact' || trimmed.startsWith('/compact ')) {
      const focus = trimmed.slice('/compact'.length).trim() || undefined;
      await this.compactActiveSession(focus);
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
      images: hydratedImages.length > 0 ? hydratedImages : undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: now,
    };

    if (session.messages.length === 0) {
      if (trimmed) {
        session.title = trimmed.replace(/\s+/g, ' ').slice(0, 48);
      } else if (attachments.length > 0) {
        session.title = `Plik: ${attachments[0].label}`.slice(0, 48);
      } else if (hydratedImages.length > 0) {
        session.title = `Obraz: ${hydratedImages[0].name}`.slice(0, 48);
      }
    }

    session.messages.push(userMsg);
    session.updatedAt = now;
    this.storage.save();

    await this.generateAssistantResponse(session);
  }

  private async generateAssistantResponse(session: ChatSession): Promise<void> {
    if (this.isGenerating || this.activeGenerationPromise) return;
    const runPromise = this.doGenerateAssistantResponse(session);
    this.activeGenerationPromise = runPromise;
    try {
      await runPromise;
    } finally {
      if (this.activeGenerationPromise === runPromise) {
        this.activeGenerationPromise = null;
      }
    }
  }

  private async doGenerateAssistantResponse(
    session: ChatSession
  ): Promise<void> {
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
      if (!this.mcpManager.isClientConnected(cfg.id)) {
        await this.mcpManager.connectServer(cfg);
      }
    }

    // Deterministic tool order (static workspace tools first, then sorted MCP tools)
    // maximizes KV-cache prefix reuse on local Strata/llama.cpp and cloud Prompt Caching.
    const activeTools = [
      ...(this.storage.getWorkspaceToolsEnabled() ? getWorkspaceTools() : []),
      ...this.mcpManager.getActiveTools(),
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
        .get<number>('maxToolIterations') || 40;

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

    const turns = buildConversationTurns(session);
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
      if (!this.panel) return;
      const webviewImages = assistantMsg.images?.map((img) =>
        this.toWebviewImage(this.panel!.webview, img)
      );
      const slimTools = assistantMsg.toolCalls?.map((tc) =>
        tc.images ? { ...tc, images: undefined } : tc
      );
      this.panel.webview.postMessage({
        type: 'activityUpdate',
        messageId: assistantMsg.id,
        activityLog: assistantMsg.activityLog,
        toolCalls: slimTools,
        images: webviewImages,
        content: assistantMsg.content,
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
      let hitMaxSteps = false;
      for (let iter = 0; iter < maxIterations; iter++) {
        if (this.abortController.signal.aborted) break;

        if (iter > 0 && assistantMsg.thinking) {
          assistantMsg.thinking += '\n\n---\n\n';
        }

        const stepNum = iter + 1;
        const contentBeforeIter = assistantMsg.content;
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
        const thinkingBeforeIter = assistantMsg.thinking || '';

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
            onReclassifyTextAsThinking: (recoveredIterThinking) => {
              notifiedThink = true;
              notifiedWrite = false;
              iterText = '';
              assistantMsg.content = contentBeforeIter;
              assistantMsg.thinking = thinkingBeforeIter
                ? `${thinkingBeforeIter}${recoveredIterThinking}`
                : recoveredIterThinking;
              this.panel?.webview.postMessage({
                type: 'streamDelta',
                messageId: assistantMsg.id,
                replaceThinking: assistantMsg.thinking,
                replaceText: assistantMsg.content,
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
              const isFirstChunkInIter = iterText.length === 0;
              iterText += delta;
              assistantMsg.content = contentBeforeIter
                ? `${contentBeforeIter}\n\n${iterText}`
                : iterText;
              const ipcDelta =
                isFirstChunkInIter && contentBeforeIter ? `\n\n${delta}` : delta;
              this.panel?.webview.postMessage({
                type: 'streamDelta',
                messageId: assistantMsg.id,
                textDelta: ipcDelta,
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
          if (
            !res.text.trim() &&
            res.stopReason &&
            /SAFETY|RECITATION|PROHIBITED|BLOCKLIST|MALFORMED_FUNCTION_CALL/i.test(
              res.stopReason
            )
          ) {
            assistantMsg.error = `Odpowiedź zatrzymana przez model (${res.stopReason}). Spróbuj przeformułować polecenie.`;
          }
          finishRunningActivities('done');
          emitActivity();
          break;
        }

        // Move intermediate narration text into the chronological Timeline (so it's shown ONCE
        // in order right above the tools, instead of getting glued together at the bottom!)
        const cleanNote = iterText.trim().replace(/\s+/g, ' ');
        assistantMsg.content = contentBeforeIter;
        if (cleanNote) {
          finishRunningActivities('done');
          const log = assistantMsg.activityLog!;
          if (log.length > 0 && log[log.length - 1].phase === 'writing') {
            log.pop();
          }
          pushActivity(
            cleanNote.slice(0, 260) + (cleanNote.length > 260 ? '…' : ''),
            'note',
            stepNum,
            { status: 'done' }
          );
        } else {
          emitActivity();
        }

        if (iter === maxIterations - 1) {
          hitMaxSteps = true;
        }

        turns.push({
          role: 'assistant',
          content: res.text,
          thinking: res.thinking || undefined,
          anthropicThinkingBlocks: res.anthropicThinkingBlocks,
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

          if (tc.parseError) {
            record.status = 'error';
            record.error = tc.parseError;
            record.durationMs = 0;
            pushActivity(
              `Błąd argumentów JSON: ${record.toolName}`,
              'tool',
              stepNum,
              { toolCallId: tc.id, status: 'error' }
            );
            turns.push({
              role: 'tool',
              toolCallId: tc.id,
              toolName: tc.name,
              content: `ERROR: Tool "${tc.name}" was NOT executed because its JSON arguments were malformed or truncated (${tc.parseError}). Retry with valid JSON or split large payloads into smaller steps.`,
            });
            emitActivity();
            continue;
          }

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
                for (const img of toolResult.images) {
                  this.storage.ensureImageExternalized(img);
                }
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

      if (this.abortController.signal.aborted) {
        if (!assistantMsg.content.includes('*(Zatrzymano)*')) {
          assistantMsg.content += assistantMsg.content
            ? '\n\n*(Zatrzymano)*'
            : '*(Zatrzymano)*';
        }
      } else if (hitMaxSteps) {
        assistantMsg.reachedMaxSteps = maxIterations;
        pushActivity(
          `Osiągnięto limit ${maxIterations} kroków — kliknij „Kontynuuj”, aby dokończyć zadanie.`,
          'note',
          maxIterations,
          { status: 'done' }
        );
      }
    } catch (err: any) {
      finishRunningActivities('error');
      if (err?.name === 'AbortError' || this.abortController?.signal.aborted) {
        if (!assistantMsg.content.includes('*(Zatrzymano)*')) {
          assistantMsg.content += assistantMsg.content
            ? '\n\n*(Zatrzymano)*'
            : '*(Zatrzymano)*';
        }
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

function getNonce(): string {
  return crypto.randomBytes(18).toString('base64url');
}

export { PrismChatController as BlokChatController };
