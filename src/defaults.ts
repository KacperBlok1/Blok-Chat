import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BLENDER_ESSENTIAL_TOOLS } from './sharedConstants';
import {
  CatalogModel,
  McpServerConfig,
  ProviderConfig,
  SamplingSettings,
} from './types';

export { BLENDER_ESSENTIAL_TOOLS };

export const DEFAULT_SYSTEM_PROMPT = `Jesteś precyzyjnym asystentem programistycznym i technicznym w VS Code (Blok-Chat).
- Odpowiadaj konkretnie, bez lania wody, w języku użytkownika (domyślnie po polsku).
- Zwracaj kompletny, gotowy kod w blokach Markdown z oznaczonym językiem.
- Gdy masz włączone narzędzia projektu (pliki/terminal) lub serwery MCP (np. Blender, Roblox), najpierw sprawdź stan przed edycją, stosuj precyzyjne zmiany i weryfikuj wynik.`;

export const DEFAULT_SAMPLING: SamplingSettings = {
  temperature: 0.6,
  topP: 0.95,
  topK: 20,
  maxOutputTokens: null, // null = MAX (bez limitu, dopóki nie skończy zadania)
  thinkingLevel: 'medium',
};

export function makeModel(
  providerId: ProviderConfig['id'],
  id: string,
  name: string,
  opts: Partial<CatalogModel> = {}
): CatalogModel {
  return {
    key: `${providerId}::${id}`,
    id,
    name,
    providerId,
    contextWindow: opts.contextWindow ?? 131072,
    maxOutputTokens: opts.maxOutputTokens,
    supportsVision: opts.supportsVision ?? true,
    supportsThinking: opts.supportsThinking ?? true,
    inputPricePerMillion: opts.inputPricePerMillion ?? 0,
    outputPricePerMillion: opts.outputPricePerMillion ?? 0,
  isCustom: opts.isCustom,
  };
}

export const DEFAULT_PROVIDERS: ProviderConfig[] = [
  {
    id: 'local',
    name: 'Lokalny serwer (Qwen / llama.cpp / LM Studio)',
    vendorLabel: 'Lokalny',
    protocol: 'openai-compatible',
    enabled: true,
    baseUrl: 'http://localhost:8080/v1',
    apiKeySecretName: 'blok.apikey.local',
    models: [
      makeModel(
        'local',
        'unsloth/Qwen3.5-35B-A3B-GGUF:Q4_K_M',
        'Qwen 3.5 35B A3B (Lokalny)',
        { contextWindow: 131072, supportsVision: true, supportsThinking: true }
      ),
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    vendorLabel: 'Anthropic',
    protocol: 'anthropic',
    enabled: true,
    baseUrl: 'https://api.anthropic.com/v1',
    apiKeySecretName: 'blok.apikey.anthropic',
    models: [
      makeModel('anthropic', 'claude-opus-5.5', 'Claude Opus 5.5', {
        contextWindow: 1000000,
        inputPricePerMillion: 15,
        outputPricePerMillion: 75,
      }),
      makeModel('anthropic', 'claude-sonnet-5.5', 'Claude Sonnet 5.5', {
        contextWindow: 1000000,
        inputPricePerMillion: 3,
        outputPricePerMillion: 15,
      }),
      makeModel('anthropic', 'claude-fable-5.2', 'Claude Fable 5.2', {
        contextWindow: 1000000,
        inputPricePerMillion: 5,
        outputPricePerMillion: 25,
      }),
      makeModel('anthropic', 'claude-mythos-5.2', 'Claude Mythos 5.2', {
        contextWindow: 1000000,
        inputPricePerMillion: 10,
        outputPricePerMillion: 50,
      }),
      makeModel('anthropic', 'claude-haiku-5.5', 'Claude Haiku 5.5', {
        contextWindow: 1000000,
        inputPricePerMillion: 0.8,
        outputPricePerMillion: 4,
      }),
    ],
  },
  {
    id: 'google',
    name: 'Google (Gemini)',
    vendorLabel: 'Google',
    protocol: 'gemini',
    enabled: true,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKeySecretName: 'blok.apikey.google',
    models: [
      makeModel('google', 'gemini-helium', 'Gemini Helium', {
        contextWindow: 1048576,
        inputPricePerMillion: 1.25,
        outputPricePerMillion: 10,
      }),
      makeModel('google', 'gemini-4-neon', 'Gemini 4 Neon', {
        contextWindow: 1048576,
        inputPricePerMillion: 1.25,
        outputPricePerMillion: 10,
      }),
      makeModel('google', 'gemini-4-carbon', 'Gemini 4 Carbon', {
        contextWindow: 1048576,
        inputPricePerMillion: 0.5,
        outputPricePerMillion: 3,
      }),
      makeModel('google', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', {
        contextWindow: 1048576,
        inputPricePerMillion: 0.25,
        outputPricePerMillion: 1.5,
      }),
      makeModel('google', 'gemini-4-argon', 'Gemini 4 Argon', {
        contextWindow: 1048576,
        inputPricePerMillion: 0.15,
        outputPricePerMillion: 0.6,
      }),
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter (Live katalog najnowszych modeli)',
    vendorLabel: 'OpenRouter',
    protocol: 'openai-compatible',
    enabled: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeySecretName: 'blok.apikey.openrouter',
    models: [
      makeModel('openrouter', 'anthropic/claude-opus-5.5', 'Claude Opus 5.5', {
        contextWindow: 1000000,
        inputPricePerMillion: 15,
        outputPricePerMillion: 75,
      }),
      makeModel('openrouter', 'anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5', {
        contextWindow: 1000000,
        inputPricePerMillion: 3,
        outputPricePerMillion: 15,
      }),
      makeModel('openrouter', 'anthropic/claude-fable-5.2', 'Claude Fable 5.2', {
        contextWindow: 1000000,
        inputPricePerMillion: 5,
        outputPricePerMillion: 25,
      }),
      makeModel('openrouter', 'google/gemini-helium', 'Gemini Helium', {
        contextWindow: 1048576,
        inputPricePerMillion: 1.25,
        outputPricePerMillion: 10,
      }),
      makeModel('openrouter', 'google/gemini-4-neon', 'Gemini 4 Neon', {
        contextWindow: 1048576,
        inputPricePerMillion: 1.25,
        outputPricePerMillion: 10,
      }),
      makeModel('openrouter', 'google/gemini-4-carbon', 'Gemini 4 Carbon', {
        contextWindow: 1048576,
        inputPricePerMillion: 0.5,
        outputPricePerMillion: 3,
      }),
      makeModel('openrouter', 'google/gemini-4-hydrogen', 'Gemini 4 Hydrogen', {
        contextWindow: 1048576,
        inputPricePerMillion: 0.25,
        outputPricePerMillion: 1.5,
      }),
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI (GPT)',
    vendorLabel: 'OpenAI',
    protocol: 'openai-compatible',
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    apiKeySecretName: 'blok.apikey.openai',
    models: [
      makeModel('openai', 'gpt-6.3-astra', 'GPT-6.3 Astra', {
        contextWindow: 1050000,
        inputPricePerMillion: 2,
        outputPricePerMillion: 8,
      }),
      makeModel('openai', 'gpt-6.2-astra-pro', 'GPT-6.2 Astra Pro', {
        contextWindow: 1050000,
        inputPricePerMillion: 5,
        outputPricePerMillion: 20,
      }),
      makeModel('openai', 'gpt-6.2-sol-pro', 'GPT-6.2 Sol Pro', {
        contextWindow: 1050000,
        inputPricePerMillion: 3,
        outputPricePerMillion: 12,
      }),
    ],
  },
];

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.6);
}

export function estimateCostUsd(
  model: CatalogModel,
  inputTokens: number,
  outputTokens: number
): number {
  const inPrice = model.inputPricePerMillion ?? 0;
  const outPrice = model.outputPricePerMillion ?? 0;
  if (inPrice === 0 && outPrice === 0) return 0;
  return (inputTokens * inPrice + outputTokens * outPrice) / 1_000_000;
}

export function readClineMcpConfigs(defaultEnabled = false): McpServerConfig[] {
  const servers: McpServerConfig[] = [];
  const home = os.homedir();

  const clinePaths = [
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

  for (const cp of clinePaths) {
    try {
      if (cp && fs.existsSync(cp)) {
        const raw = JSON.parse(fs.readFileSync(cp, 'utf8'));
        const mcpServers = raw?.mcpServers;
        if (mcpServers && typeof mcpServers === 'object') {
          for (const [id, cfg] of Object.entries<any>(mcpServers)) {
            if (!cfg?.command) continue;
            if (/^(?:ws|workspace)$/i.test(id)) continue;
            const existingIdx = servers.findIndex((s) => s.id === id);
            const next: McpServerConfig = {
              id,
              command: String(cfg.command),
              args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
              env: cfg.env && typeof cfg.env === 'object' ? cfg.env : undefined,
              cwd: cfg.cwd ? String(cfg.cwd) : undefined,
              enabled: defaultEnabled,
              enabledTools: null,
              timeoutSeconds:
                typeof cfg.timeout === 'number' ? cfg.timeout : 180,
            };
            if (existingIdx >= 0) servers[existingIdx] = next;
            else servers.push(next);
          }
        }
      }
    } catch {
      // Ignore malformed external config
    }
  }

  return servers;
}

export function detectDefaultMcpServers(): McpServerConfig[] {
  const servers = readClineMcpConfigs(false);
  const home = os.homedir();

  if (!servers.some((s) => s.id === 'blender')) {
    const blenderDir = path.join(home, 'blender_mcp', 'mcp');
    if (fs.existsSync(blenderDir)) {
      servers.push({
        id: 'blender',
        command: 'uv',
        args: ['--directory', blenderDir, 'run', 'blender-mcp'],
        enabled: false,
        enabledTools: null,
        timeoutSeconds: 180,
      });
    }
  }

  return servers;
}
