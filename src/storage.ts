import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  DEFAULT_PROVIDERS,
  DEFAULT_SAMPLING,
  DEFAULT_SYSTEM_PROMPT,
  detectDefaultMcpServers,
  makeModel,
} from './defaults';
import {
  ApiRateLimitInfo,
  CatalogModel,
  ChatMessage,
  ChatSession,
  ImageAttachment,
  McpServerConfig,
  ModelUsageSummary,
  PermissionMode,
  ProviderConfig,
  ProviderVendor,
  SamplingSettings,
  UsageDashboardSnapshot,
  UsageEvent,
  WindowUsageSummary,
} from './types';

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

interface PersistedSettings {
  version: number;
  providers: ProviderConfig[];
  sampling: SamplingSettings;
  defaultSystemPrompt: string;
  mcpConfigs: McpServerConfig[];
  activeSessionId?: string;
  usageLog: UsageEvent[];
  claudeRateLimit?: ApiRateLimitInfo;
  workspaceToolsEnabled: boolean;
  permissionMode: PermissionMode;
  autoLoadProjectRules: boolean;
  obsidianExportDir: string;
}

interface SessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
}

interface StoredImageRef extends Omit<ImageAttachment, 'dataUrl'> {
  dataUrl?: string;
  mediaFile?: string;
}

/**
 * Atomic file write: writes to a temp file first, then atomically renames over target.
 * Prevents half-written/corrupted JSON if VS Code reloads or exits mid-save.
 */
function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const json = JSON.stringify(data);
  fs.writeFileSync(tmpPath, json, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export class PrismStorage {
  private readonly rootDir: string;
  private readonly settingsFile: string;
  private readonly sessionsDir: string;
  private readonly mediaDir: string;
  private settings: PersistedSettings;
  private activeSession: ChatSession;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.rootDir = context.globalStorageUri.fsPath;
    this.settingsFile = path.join(this.rootDir, 'settings.json');
    this.sessionsDir = path.join(this.rootDir, 'sessions');
    this.mediaDir = path.join(this.rootDir, 'media');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.mediaDir, { recursive: true });

    this.settings = this.loadOrMigrateSettings();
    this.activeSession = this.loadInitialActiveSession();
  }

  private loadOrMigrateSettings(): PersistedSettings {
    // 1. Primary v3+ split storage: settings.json
    if (fs.existsSync(this.settingsFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
        return this.normalizeSettings(parsed);
      } catch (err) {
        this.backupCorruptedFile(this.settingsFile);
        console.error('BlokChat settings.json parse error, backed up:', err);
      }
    }

    // 2. Migrate from legacy monolithic blok-chat-v2.json or blok-chat-data.json
    const legacyCandidates = [
      path.join(this.rootDir, 'blok-chat-v2.json'),
      path.join(this.rootDir, 'blok-chat-data.json'),
    ];
    for (const legacyFile of legacyCandidates) {
      if (!fs.existsSync(legacyFile)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
        const settings = this.normalizeSettings(parsed);
        const defaultModelKey = getFirstAvailableModelKey(settings.providers);

        // Migrate every session into its own sessions/<id>.json + externalized media/
        if (Array.isArray(parsed.sessions)) {
          for (const rawSess of parsed.sessions) {
            const sess = this.normalizeSession(rawSess, defaultModelKey);
            this.writeSessionFile(sess);
          }
        }
        atomicWriteJson(this.settingsFile, settings);
        return settings;
      } catch (err) {
        this.backupCorruptedFile(legacyFile);
        console.error('BlokChat legacy migration failed, backed up:', err);
      }
    }

    // 3. Brand new install
    const fresh: PersistedSettings = {
      version: 4,
      providers: cloneDefaultProviders(),
      sampling: { ...DEFAULT_SAMPLING },
      defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
      mcpConfigs: detectDefaultMcpServers(),
      usageLog: [],
      workspaceToolsEnabled: false,
      permissionMode: 'ask_important',
      autoLoadProjectRules: true,
      obsidianExportDir: detectDefaultObsidianDir(),
    };
    atomicWriteJson(this.settingsFile, fresh);
    return fresh;
  }

  private normalizeSettings(parsed: any): PersistedSettings {
    const providers: ProviderConfig[] =
      parsed.version >= 2 &&
      Array.isArray(parsed.providers) &&
      parsed.providers.length > 0
        ? mergeDefaultProviders(parsed.providers, parsed.version < 3)
        : cloneDefaultProviders();

    const rawSampling = parsed.sampling || {};
    const validLevels = ['off', 'low', 'medium', 'high', 'max'];
    const migratedLevel = validLevels.includes(rawSampling.thinkingLevel)
      ? rawSampling.thinkingLevel
      : rawSampling.thinkingEnabled === false
        ? 'off'
        : 'medium';

    const sampling: SamplingSettings = {
      ...DEFAULT_SAMPLING,
      ...rawSampling,
      thinkingLevel: migratedLevel,
    };

    const mcpConfigs: McpServerConfig[] = Array.isArray(parsed.mcpConfigs)
      ? parsed.mcpConfigs
      : detectDefaultMcpServers();

    const usageLog: UsageEvent[] = Array.isArray(parsed.usageLog)
      ? parsed.usageLog.map((e: any) => ({
          timestamp: Number(e.timestamp) || Date.now(),
          providerId: (e.providerId ||
            (e.provider === 'anthropic'
              ? 'anthropic'
              : e.provider === 'gemini'
                ? 'google'
                : 'local')) as ProviderVendor,
          modelKey: String(
            e.modelKey || `${e.providerId || 'local'}::${e.modelId || ''}`
          ),
          modelId: String(e.modelId || ''),
          modelName: String(e.modelName || e.modelId || ''),
          inputTokens: Number(e.inputTokens) || 0,
          outputTokens: Number(e.outputTokens) || 0,
          totalTokens: Number(e.totalTokens) || 0,
          costUsd: Number(e.costUsd) || 0,
        }))
      : [];

    return {
      version: 4,
      providers,
      sampling,
      defaultSystemPrompt:
        typeof parsed.defaultSystemPrompt === 'string'
          ? parsed.defaultSystemPrompt
          : DEFAULT_SYSTEM_PROMPT,
      mcpConfigs,
      activeSessionId: parsed.activeSessionId,
      usageLog,
      claudeRateLimit: parsed.claudeRateLimit,
      workspaceToolsEnabled: Boolean(parsed.workspaceToolsEnabled),
      permissionMode:
        parsed.permissionMode === 'ask_all' ||
        parsed.permissionMode === 'ask_important' ||
        parsed.permissionMode === 'bypass'
          ? parsed.permissionMode
          : 'ask_important',
      autoLoadProjectRules: parsed.autoLoadProjectRules !== false,
      obsidianExportDir:
        typeof parsed.obsidianExportDir === 'string' &&
        parsed.obsidianExportDir.trim()
          ? parsed.obsidianExportDir
          : detectDefaultObsidianDir(),
    };
  }

  private normalizeSession(raw: any, fallbackModelKey: string): ChatSession {
    return {
      id: String(
        raw?.id || `chat-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      ),
      title: String(raw?.title || 'Nowa rozmowa'),
      createdAt: Number(raw?.createdAt) || Date.now(),
      updatedAt: Number(raw?.updatedAt) || Date.now(),
      modelKey:
        typeof raw?.modelKey === 'string' && raw.modelKey.includes('::')
          ? raw.modelKey
          : fallbackModelKey,
      customSystemPrompt: raw?.customSystemPrompt,
      messages: Array.isArray(raw?.messages) ? raw.messages : [],
    };
  }

  private backupCorruptedFile(filePath: string): void {
    try {
      const bak = `${filePath}.corrupted-${Date.now()}.bak`;
      fs.copyFileSync(filePath, bak);
    } catch {
      // ignore
    }
  }

  private sessionFilePath(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.sessionsDir, `${safeId}.json`);
  }

  private externalizeImagesInMessage(msg: ChatMessage): any {
    const dehydrateList = (
      imgs?: ImageAttachment[]
    ): StoredImageRef[] | undefined => {
      if (!imgs || imgs.length === 0) return undefined;
      return imgs.map((img) => {
        const ref: StoredImageRef = {
          id: img.id,
          name: img.name,
          mimeType: img.mimeType,
          sourcePath: img.sourcePath,
        };
        if (img.dataUrl && img.dataUrl.startsWith('data:')) {
          const match = /^data:([^;]+);base64,(.+)$/s.exec(img.dataUrl);
          if (match) {
            const ext = match[1].split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
            const safeImgId = img.id.replace(/[^a-zA-Z0-9_-]/g, '_');
            const mediaName = `${safeImgId}.${ext}`;
            const mediaPath = path.join(this.mediaDir, mediaName);
            if (!fs.existsSync(mediaPath)) {
              try {
                fs.writeFileSync(mediaPath, Buffer.from(match[2], 'base64'));
              } catch {
                // fallback to inline if disk write fails
                ref.dataUrl = img.dataUrl;
                return ref;
              }
            }
            ref.mediaFile = mediaName;
            return ref;
          }
        }
        ref.dataUrl = img.dataUrl;
        return ref;
      });
    };

    return {
      ...msg,
      images: dehydrateList(msg.images),
      toolCalls: msg.toolCalls?.map((tc) => ({
        ...tc,
        images: dehydrateList(tc.images),
      })),
    };
  }

  private hydrateImagesInSession(session: ChatSession): ChatSession {
    const hydrateList = (
      imgs?: StoredImageRef[]
    ): ImageAttachment[] | undefined => {
      if (!imgs || imgs.length === 0) return undefined;
      const out: ImageAttachment[] = [];
      for (const img of imgs) {
        let dataUrl = img.dataUrl || '';
        if (!dataUrl && img.mediaFile) {
          const mediaPath = path.join(this.mediaDir, img.mediaFile);
          try {
            if (fs.existsSync(mediaPath)) {
              const b64 = fs.readFileSync(mediaPath).toString('base64');
              dataUrl = `data:${img.mimeType || 'image/png'};base64,${b64}`;
            }
          } catch {
            // ignore missing media file
          }
        }
        if (dataUrl) {
          out.push({
            id: img.id,
            name: img.name,
            mimeType: img.mimeType || 'image/png',
            dataUrl,
            sourcePath: img.sourcePath,
          });
        }
      }
      return out.length > 0 ? out : undefined;
    };

    return {
      ...session,
      messages: session.messages.map((m: any) => ({
        ...m,
        images: hydrateList(m.images),
        toolCalls: Array.isArray(m.toolCalls)
          ? m.toolCalls.map((tc: any) => ({
              ...tc,
              images: hydrateList(tc.images),
            }))
          : undefined,
      })),
    };
  }

  private writeSessionFile(session: ChatSession): void {
    try {
      const dehydrated = {
        ...session,
        messages: session.messages.map((m) =>
          this.externalizeImagesInMessage(m)
        ),
      };
      atomicWriteJson(this.sessionFilePath(session.id), dehydrated);
    } catch (err) {
      console.error(`BlokChat writeSessionFile(${session.id}) failed:`, err);
    }
  }

  private readSessionFile(id: string): ChatSession | null {
    const fp = this.sessionFilePath(id);
    if (!fs.existsSync(fp)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
      const fallbackKey = getFirstAvailableModelKey(this.settings.providers);
      const norm = this.normalizeSession(raw, fallbackKey);
      return this.hydrateImagesInSession(norm);
    } catch {
      return null;
    }
  }

  private loadInitialActiveSession(): ChatSession {
    if (this.settings.activeSessionId) {
      const loaded = this.readSessionFile(this.settings.activeSessionId);
      if (loaded) return loaded;
    }
    const all = this.listSessionSummaries();
    if (all.length > 0) {
      const latest = this.readSessionFile(all[0].id);
      if (latest) {
        this.settings.activeSessionId = latest.id;
        this.saveSettings();
        return latest;
      }
    }
    return this.createSession(
      getFirstAvailableModelKey(this.settings.providers)
    );
  }

  /**
   * Scans sessions/*.json directly from disk so chats from multiple VS Code windows
   * or previous sessions are ALWAYS visible and never overwritten by stale memory!
   */
  listSessionSummaries(): SessionSummary[] {
    const summaries: SessionSummary[] = [];
    try {
      const files = fs
        .readdirSync(this.sessionsDir)
        .filter((f) => f.endsWith('.json'));
      for (const f of files) {
        const fp = path.join(this.sessionsDir, f);
        try {
          const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
          if (!raw?.id) continue;
          summaries.push({
            id: String(raw.id),
            title: String(raw.title || 'Nowa rozmowa'),
            createdAt: Number(raw.createdAt) || 0,
            updatedAt: Number(raw.updatedAt) || 0,
            messageCount: Array.isArray(raw.messages) ? raw.messages.length : 0,
          });
        } catch {
          // skip unreadable session file without deleting it
        }
      }
    } catch {
      // ignore
    }

    // Ensure current in-memory active session is always represented with freshest metadata
    if (this.activeSession) {
      const idx = summaries.findIndex((s) => s.id === this.activeSession.id);
      const curSummary: SessionSummary = {
        id: this.activeSession.id,
        title: this.activeSession.title,
        createdAt: this.activeSession.createdAt,
        updatedAt: this.activeSession.updatedAt,
        messageCount: this.activeSession.messages.length,
      };
      if (idx >= 0) summaries[idx] = curSummary;
      else summaries.push(curSummary);
    }

    summaries.sort((a, b) => b.updatedAt - a.updatedAt);
    return summaries;
  }

  private saveSettings(): void {
    try {
      const cutoff = Date.now() - RETENTION_MS;
      if (this.settings.usageLog.length > 0) {
        this.settings.usageLog = this.settings.usageLog.filter(
          (e) => e.timestamp >= cutoff
        );
      }
      atomicWriteJson(this.settingsFile, this.settings);
    } catch (err) {
      console.error('BlokChat saveSettings failed:', err);
    }
  }

  save(): void {
    if (this.activeSession) {
      this.writeSessionFile(this.activeSession);
    }
    this.saveSettings();
  }

  // Providers & Models
  getProviders(): ProviderConfig[] {
    return this.settings.providers;
  }

  getProvider(id: ProviderVendor): ProviderConfig {
    return (
      this.settings.providers.find((p) => p.id === id) ||
      this.settings.providers[0]
    );
  }

  async getProvidersWithKeyStatus(): Promise<
    Array<ProviderConfig & { hasApiKey: boolean }>
  > {
    const out: Array<ProviderConfig & { hasApiKey: boolean }> = [];
    for (const p of this.settings.providers) {
      const key = await this.getProviderApiKey(p);
      out.push({ ...p, hasApiKey: Boolean(key) });
    }
    return out;
  }

  async getProviderApiKey(provider: ProviderConfig): Promise<string> {
    const k = await this.context.secrets.get(provider.apiKeySecretName);
    if (k) return k;
    const legacyMap: Record<ProviderVendor, string> = {
      local: 'prism.apikey.local-qwen',
      anthropic: 'prism.apikey.anthropic',
      google: 'prism.apikey.gemini',
      openrouter: 'prism.apikey.openrouter',
      openai: 'prism.apikey.openai',
    };
    return (await this.context.secrets.get(legacyMap[provider.id])) || '';
  }

  async setProviderApiKey(
    providerId: ProviderVendor,
    apiKey: string
  ): Promise<void> {
    const provider = this.getProvider(providerId);
    if (!apiKey.trim()) {
      await this.context.secrets.delete(provider.apiKeySecretName);
    } else {
      await this.context.secrets.store(provider.apiKeySecretName, apiKey.trim());
    }
  }

  updateProvider(
    id: ProviderVendor,
    patch: Partial<
      Pick<
        ProviderConfig,
        'enabled' | 'baseUrl' | 'models' | 'lastSyncedAt' | 'syncError'
      >
    >
  ): void {
    const p = this.settings.providers.find((x) => x.id === id);
    if (!p) return;
    Object.assign(p, patch);
    this.saveSettings();
  }

  addCustomModel(
    providerId: ProviderVendor,
    modelId: string,
    name?: string
  ): CatalogModel {
    const p = this.getProvider(providerId);
    const cleanId = modelId.trim();
    const existing = p.models.find((m) => m.id === cleanId);
    if (existing) return existing;
    const model = makeModel(providerId, cleanId, (name || cleanId).trim());
    p.models.unshift(model);
    this.saveSettings();
    return model;
  }

  getAvailableModels(): CatalogModel[] {
    const list: CatalogModel[] = [];
    for (const p of this.settings.providers) {
      if (!p.enabled) continue;
      list.push(...p.models);
    }
    return list;
  }

  resolveModelAndProvider(modelKey: string): {
    provider: ProviderConfig;
    model: CatalogModel;
  } {
    const available = this.getAvailableModels();
    let model = available.find((m) => m.key === modelKey);
    if (!model) {
      for (const p of this.settings.providers) {
        const found = p.models.find((m) => m.key === modelKey);
        if (found) {
          model = found;
          break;
        }
      }
    }
    if (!model) {
      model =
        available[0] ||
        this.settings.providers[0].models[0] ||
        DEFAULT_PROVIDERS[0].models[0];
    }
    const provider = this.getProvider(model.providerId);
    return { provider, model };
  }

  // Sampling & System Prompt
  getSampling(): SamplingSettings {
    return this.settings.sampling;
  }

  setSampling(next: Partial<SamplingSettings>): void {
    const cur = this.settings.sampling;
    const validLevels = ['off', 'low', 'medium', 'high', 'max'];
    const level = validLevels.includes(String(next.thinkingLevel))
      ? (next.thinkingLevel as SamplingSettings['thinkingLevel'])
      : cur.thinkingLevel;
    this.settings.sampling = {
      temperature:
        next.temperature !== undefined
          ? clampNum(next.temperature, 0, 2, cur.temperature)
          : cur.temperature,
      topP:
        next.topP !== undefined
          ? clampNum(next.topP, 0, 1, cur.topP)
          : cur.topP,
      topK:
        next.topK !== undefined
          ? Math.max(0, Math.round(Number(next.topK) || 0))
          : cur.topK,
      maxOutputTokens:
        next.maxOutputTokens !== undefined
          ? next.maxOutputTokens && Number(next.maxOutputTokens) > 0
            ? Math.round(Number(next.maxOutputTokens))
            : null
          : cur.maxOutputTokens,
      thinkingLevel: level,
    };
    this.saveSettings();
  }

  getDefaultSystemPrompt(): string {
    return this.settings.defaultSystemPrompt;
  }

  setDefaultSystemPrompt(prompt: string): void {
    this.settings.defaultSystemPrompt = prompt;
    this.saveSettings();
  }

  // Workspace Tools, Permissions, Rules, Obsidian
  getWorkspaceToolsEnabled(): boolean {
    return this.settings.workspaceToolsEnabled;
  }

  setWorkspaceToolsEnabled(enabled: boolean): void {
    this.settings.workspaceToolsEnabled = enabled;
    this.saveSettings();
  }

  getPermissionMode(): PermissionMode {
    return this.settings.permissionMode;
  }

  setPermissionMode(mode: PermissionMode): void {
    this.settings.permissionMode = mode;
    this.saveSettings();
  }

  getAutoLoadProjectRules(): boolean {
    return this.settings.autoLoadProjectRules;
  }

  setAutoLoadProjectRules(enabled: boolean): void {
    this.settings.autoLoadProjectRules = enabled;
    this.saveSettings();
  }

  getObsidianExportDir(): string {
    return this.settings.obsidianExportDir;
  }

  setObsidianExportDir(dir: string): void {
    this.settings.obsidianExportDir = dir.trim();
    this.saveSettings();
  }

  // Usage Tracking (5h & 7d rolling windows + per-model breakdown)
  recordUsage(event: UsageEvent, claudeRateLimit?: ApiRateLimitInfo): void {
    if (event.totalTokens > 0 || event.inputTokens > 0 || event.outputTokens > 0) {
      this.settings.usageLog.push(event);
    }
    if (claudeRateLimit) {
      this.settings.claudeRateLimit = claudeRateLimit;
    }
    this.saveSettings();
  }

  resetUsage(scope: 'all' | '5h'): void {
    if (scope === 'all') {
      this.settings.usageLog = [];
    } else if (scope === '5h') {
      const cutoff = Date.now() - FIVE_HOURS_MS;
      this.settings.usageLog = this.settings.usageLog.filter(
        (e) => e.timestamp < cutoff
      );
    }
    this.saveSettings();
  }

  getUsageDashboard(): UsageDashboardSnapshot {
    const now = Date.now();
    const claudeEvents = this.settings.usageLog.filter(isClaudeEvent);
    const geminiEvents = this.settings.usageLog.filter(isGeminiEvent);

    const modelMap = new Map<
      string,
      {
        modelKey: string;
        modelId: string;
        modelName: string;
        providerId: ProviderVendor;
        events: UsageEvent[];
      }
    >();

    for (const p of this.settings.providers) {
      if (!p.enabled) continue;
      for (const m of p.models.slice(0, 6)) {
        if (p.id === 'google' || p.id === 'anthropic' || p.id === 'local') {
          modelMap.set(m.key, {
            modelKey: m.key,
            modelId: m.id,
            modelName: m.name,
            providerId: p.id,
            events: [],
          });
        }
      }
    }

    for (const ev of this.settings.usageLog) {
      let bucket = modelMap.get(ev.modelKey);
      if (!bucket) {
        bucket = {
          modelKey: ev.modelKey,
          modelId: ev.modelId,
          modelName: ev.modelName,
          providerId: ev.providerId,
          events: [],
        };
        modelMap.set(ev.modelKey, bucket);
      }
      bucket.events.push(ev);
    }

    const allModels: ModelUsageSummary[] = Array.from(modelMap.values()).map(
      (entry) => ({
        modelKey: entry.modelKey,
        modelId: entry.modelId,
        modelName: entry.modelName,
        providerId: entry.providerId,
        window5h: computeWindow(entry.events, now, FIVE_HOURS_MS),
        window7d: computeWindow(entry.events, now, SEVEN_DAYS_MS),
      })
    );

    allModels.sort((a, b) => b.window7d.totalTokens - a.window7d.totalTokens);

    return {
      claude: {
        window5h: computeWindow(claudeEvents, now, FIVE_HOURS_MS),
        window7d: computeWindow(claudeEvents, now, SEVEN_DAYS_MS),
        apiRateLimit: this.settings.claudeRateLimit,
        perModel: allModels.filter(
          (m) => m.providerId === 'anthropic' || /claude/i.test(m.modelId)
        ),
      },
      gemini: {
        window5h: computeWindow(geminiEvents, now, FIVE_HOURS_MS),
        window7d: computeWindow(geminiEvents, now, SEVEN_DAYS_MS),
        perModel: allModels.filter(
          (m) => m.providerId === 'google' || /gemini/i.test(m.modelId)
        ),
      },
      allModels,
    };
  }

  // MCP
  getMcpConfigs(): McpServerConfig[] {
    return this.settings.mcpConfigs;
  }

  setMcpConfigs(configs: McpServerConfig[]): void {
    this.settings.mcpConfigs = configs;
    this.saveSettings();
  }

  upsertMcpConfig(config: McpServerConfig): void {
    const idx = this.settings.mcpConfigs.findIndex((c) => c.id === config.id);
    if (idx >= 0) this.settings.mcpConfigs[idx] = config;
    else this.settings.mcpConfigs.push(config);
    this.saveSettings();
  }

  deleteMcpConfig(id: string): void {
    this.settings.mcpConfigs = this.settings.mcpConfigs.filter(
      (c) => c.id !== id
    );
    this.saveSettings();
  }

  // Sessions (per-file isolated, multi-window safe!)
  getActiveSession(): ChatSession {
    if (!this.activeSession) {
      this.activeSession = this.createSession();
    }
    return this.activeSession;
  }

  setActiveSession(id: string): ChatSession | undefined {
    // Save current session before switching
    if (this.activeSession && this.activeSession.messages.length > 0) {
      this.writeSessionFile(this.activeSession);
    }
    const loaded = this.readSessionFile(id);
    if (loaded) {
      this.activeSession = loaded;
      this.settings.activeSessionId = loaded.id;
      this.saveSettings();
      return loaded;
    }
    return undefined;
  }

  createSession(modelKey?: string): ChatSession {
    // If current active session already has 0 messages, reuse it instead of creating empty clutter
    if (this.activeSession && this.activeSession.messages.length === 0) {
      if (modelKey) this.activeSession.modelKey = modelKey;
      this.activeSession.updatedAt = Date.now();
      this.writeSessionFile(this.activeSession);
      return this.activeSession;
    }
    // Persist outgoing non-empty session first
    if (this.activeSession && this.activeSession.messages.length > 0) {
      this.writeSessionFile(this.activeSession);
    }

    const now = Date.now();
    const session: ChatSession = {
      id: `chat-${now}-${Math.random().toString(36).slice(2, 7)}`,
      title: 'Nowa rozmowa',
      createdAt: now,
      updatedAt: now,
      modelKey:
        modelKey ||
        this.activeSession?.modelKey ||
        getFirstAvailableModelKey(this.settings.providers),
      messages: [],
    };
    this.activeSession = session;
    this.settings.activeSessionId = session.id;
    this.writeSessionFile(session);
    this.saveSettings();
    return session;
  }

  deleteSession(id: string): ChatSession {
    try {
      const fp = this.sessionFilePath(id);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // ignore
    }

    if (this.activeSession?.id === id) {
      const remaining = this.listSessionSummaries().filter((s) => s.id !== id);
      if (remaining.length > 0) {
        const next = this.readSessionFile(remaining[0].id);
        if (next) {
          this.activeSession = next;
          this.settings.activeSessionId = next.id;
          this.saveSettings();
          return next;
        }
      }
      // Force fresh empty session
      this.activeSession = undefined as any;
      return this.createSession();
    }
    return this.activeSession;
  }

  renameSession(id: string, title: string): void {
    const clean = title.trim();
    if (!clean) return;
    if (this.activeSession?.id === id) {
      this.activeSession.title = clean;
      this.activeSession.updatedAt = Date.now();
      this.writeSessionFile(this.activeSession);
      return;
    }
    const loaded = this.readSessionFile(id);
    if (loaded) {
      loaded.title = clean;
      loaded.updatedAt = Date.now();
      this.writeSessionFile(loaded);
    }
  }
}

function detectDefaultObsidianDir(): string {
  const candidates = [
    path.join(
      process.env.USERPROFILE || '',
      'OneDrive',
      'Документи',
      'Drugi mozg',
      'Projekty'
    ),
    path.join(
      process.env.USERPROFILE || '',
      'OneDrive',
      'Dokumenty',
      'Drugi mozg',
      'Projekty'
    ),
  ];
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return '';
}

function cloneDefaultProviders(): ProviderConfig[] {
  return JSON.parse(JSON.stringify(DEFAULT_PROVIDERS));
}

function mergeDefaultProviders(
  saved: ProviderConfig[],
  refreshCloudDefaults = false
): ProviderConfig[] {
  const out = saved.map((p) => {
    if (refreshCloudDefaults && p.id !== 'local' && !p.lastSyncedAt) {
      const def = DEFAULT_PROVIDERS.find((d) => d.id === p.id);
      if (def) {
        return {
          ...p,
          models: JSON.parse(JSON.stringify(def.models)),
          syncError: undefined,
        };
      }
    }
    return p;
  });
  for (const def of DEFAULT_PROVIDERS) {
    if (!out.some((p) => p.id === def.id)) {
      out.push(JSON.parse(JSON.stringify(def)));
    }
  }
  return out;
}

function getFirstAvailableModelKey(providers: ProviderConfig[]): string {
  for (const p of providers) {
    if (p.enabled && p.models.length > 0) return p.models[0].key;
  }
  return providers[0]?.models[0]?.key || DEFAULT_PROVIDERS[0].models[0].key;
}

function clampNum(val: any, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function isClaudeEvent(ev: UsageEvent): boolean {
  return ev.providerId === 'anthropic' || /claude/i.test(ev.modelId);
}

function isGeminiEvent(ev: UsageEvent): boolean {
  return ev.providerId === 'google' || /gemini/i.test(ev.modelId);
}

function computeWindow(
  events: UsageEvent[],
  now: number,
  windowMs: number
): WindowUsageSummary {
  const cutoff = now - windowMs;
  const inWindow = events.filter((e) => e.timestamp >= cutoff);
  const inputTokens = inWindow.reduce((sum, e) => sum + e.inputTokens, 0);
  const outputTokens = inWindow.reduce((sum, e) => sum + e.outputTokens, 0);
  const totalTokens = inWindow.reduce((sum, e) => sum + e.totalTokens, 0);
  const costUsd = inWindow.reduce((sum, e) => sum + e.costUsd, 0);

  let nextResetAt: number | undefined;
  if (inWindow.length > 0) {
    const oldest = Math.min(...inWindow.map((e) => e.timestamp));
    nextResetAt = oldest + windowMs;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    requests: inWindow.length,
    costUsd,
    nextResetAt,
  };
}
