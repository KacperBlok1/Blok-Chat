export type ProviderType = 'openai-compatible' | 'anthropic' | 'gemini';
export type ProviderVendor =
  | 'local'
  | 'anthropic'
  | 'google'
  | 'openrouter'
  | 'openai';
export type PermissionMode = 'ask_all' | 'ask_important' | 'bypass';
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'max';
export type SttModelSize = 'base' | 'small' | 'medium' | 'large-v3-turbo';
export type SttLanguage = 'pl' | 'auto' | 'en';

export interface SttSettings {
  model: SttModelSize;
  language: SttLanguage;
  autoSend: boolean;
}

export interface SttStatus {
  state: 'idle' | 'recording' | 'transcribing';
  startedAt?: number;
  message?: string;
}

export interface CatalogModel {
  /** Composite key: `${providerId}::${id}` */
  key: string;
  id: string;
  name: string;
  providerId: ProviderVendor;
  contextWindow: number;
  maxOutputTokens?: number;
  supportsVision: boolean;
  supportsThinking: boolean;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  isCustom?: boolean;
}

export interface ProviderConfig {
  id: ProviderVendor;
  name: string;
  vendorLabel: string;
  protocol: ProviderType;
  enabled: boolean;
  baseUrl: string;
  apiKeySecretName: string;
  models: CatalogModel[];
  lastSyncedAt?: number;
  syncError?: string;
}

export interface SamplingSettings {
  temperature: number;
  topP: number;
  topK: number;
  /** null = MAX / unlimited until model finishes */
  maxOutputTokens: number | null;
  thinkingLevel: ThinkingLevel;
}

export interface McpToolPreset {
  id: string;
  name: string;
  tools: string[];
}

export interface McpServerConfig {
  id: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled: boolean;
  enabledTools?: string[] | null;
  presets?: McpToolPreset[];
  timeoutSeconds?: number;
}

export interface McpToolInfo {
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  estimatedTokens: number;
}

export interface McpServerState {
  id: string;
  status: 'disconnected' | 'connecting' | 'connected' | 'error';
  error?: string;
  tools: McpToolInfo[];
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  sourcePath?: string;
  mediaFile?: string;
}

export interface ContextAttachment {
  id: string;
  kind: 'selection' | 'file' | 'problems' | 'folder' | 'git';
  label: string;
  filePath?: string;
  language?: string;
  content: string;
}

export interface ToolCallRecord {
  id: string;
  serverId: string;
  toolName: string;
  qualifiedName: string;
  args: Record<string, unknown>;
  status: 'awaiting_approval' | 'running' | 'done' | 'error' | 'rejected';
  resultText?: string;
  images?: ImageAttachment[];
  durationMs?: number;
  error?: string;
}

export interface PendingApproval {
  id: string;
  toolCallId: string;
  serverId: string;
  toolName: string;
  title: string;
  detail: string;
  risk: 'read' | 'write' | 'command' | 'mcp';
  args: Record<string, unknown>;
}

export interface MessageStats {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimated?: boolean;
  ttftMs?: number;
  totalMs?: number;
  tokensPerSecond?: number;
  costUsd?: number;
  modelName?: string;
}

export interface FileCheckpointEntry {
  relPath: string;
  absPath: string;
  existed: boolean;
  originalContent?: string;
}

export interface ActivityStep {
  id: string;
  step: number;
  text: string;
  phase: 'connecting' | 'thinking' | 'writing' | 'tool' | 'approval' | 'note';
  status: 'running' | 'done' | 'error';
  startedAt: number;
  durationMs?: number;
  toolCallId?: string;
}

export interface CompactionMeta {
  beforeTokens: number;
  afterTokens: number;
  compactedMessagesCount: number;
  keptRecentMessagesCount: number;
  touchedFiles: string[];
  focusInstruction?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking?: string;
  thinkingMs?: number;
  images?: ImageAttachment[];
  attachments?: ContextAttachment[];
  toolCalls?: ToolCallRecord[];
  activityLog?: ActivityStep[];
  reachedMaxSteps?: number;
  checkpoint?: FileCheckpointEntry[];
  checkpointReverted?: boolean;
  isCompactionSummary?: boolean;
  compactionMeta?: CompactionMeta;
  stats?: MessageStats;
  timestamp: number;
  error?: string;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  modelKey: string;
  customSystemPrompt?: string;
  messages: ChatMessage[];
}

export interface ApiRateLimitInfo {
  requestsLimit?: number;
  requestsRemaining?: number;
  requestsReset?: string;
  tokensLimit?: number;
  tokensRemaining?: number;
  tokensReset?: string;
  updatedAt: number;
}

export interface UsageEvent {
  id?: string;
  timestamp: number;
  providerId: ProviderVendor;
  modelKey: string;
  modelId: string;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface WindowUsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  requests: number;
  costUsd: number;
  nextResetAt?: number;
}

export interface ModelUsageSummary {
  modelKey: string;
  modelId: string;
  modelName: string;
  providerId: ProviderVendor;
  window5h: WindowUsageSummary;
  window7d: WindowUsageSummary;
}

export interface UsageDashboardSnapshot {
  claude: {
    window5h: WindowUsageSummary;
    window7d: WindowUsageSummary;
    apiRateLimit?: ApiRateLimitInfo;
    perModel: ModelUsageSummary[];
  };
  gemini: {
    window5h: WindowUsageSummary;
    window7d: WindowUsageSummary;
    perModel: ModelUsageSummary[];
  };
  allModels: ModelUsageSummary[];
}

export interface LiveStatus {
  messageId: string;
  text: string;
  phase: 'connecting' | 'thinking' | 'writing' | 'tool' | 'approval';
  step?: number;
  startedAt: number;
}

export interface StateSnapshot {
  sessions: Array<{
    id: string;
    title: string;
    updatedAt: number;
    messageCount: number;
  }>;
  activeSession: ChatSession;
  providers: Array<ProviderConfig & { hasApiKey: boolean }>;
  availableModels: CatalogModel[];
  sampling: SamplingSettings;
  defaultSystemPrompt: string;
  mcpConfigs: McpServerConfig[];
  mcpStates: McpServerState[];
  activeContextTokens: number;
  mcpToolsTokenOverhead: number;
  workspaceToolsEnabled: boolean;
  workspaceToolsTokenOverhead: number;
  permissionMode: PermissionMode;
  pendingApproval: PendingApproval | null;
  projectRulesFile?: string;
  autoLoadProjectRules: boolean;
  obsidianExportDir: string;
  sttSettings: SttSettings;
  sttStatus: SttStatus;
  isGenerating: boolean;
  liveStatus: LiveStatus | null;
  isSyncingModels: boolean;
  usage: UsageDashboardSnapshot;
  activeEditorInfo?: {
    fileName: string;
    hasSelection: boolean;
    selectionLines?: string;
    problemCount: number;
  };
}
