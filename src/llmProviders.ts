import { estimateTokens, makeModel } from './defaults';
import { QualifiedMcpTool } from './mcpManager';
import {
  ApiRateLimitInfo,
  CatalogModel,
  ImageAttachment,
  ProviderConfig,
  SamplingSettings,
  ThinkingLevel,
} from './types';

function thinkingBudgetForLevel(level: ThinkingLevel): number {
  switch (level) {
    case 'off':
      return 0;
    case 'low':
      return 2048;
    case 'medium':
      return 8192;
    case 'high':
      return 16384;
    case 'max':
      return 32768;
  }
}

export interface LlmToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LlmConversationTurn {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  images?: ImageAttachment[];
  toolCalls?: LlmToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface StreamCallbacks {
  onThinkingDelta: (delta: string) => void;
  onTextDelta: (delta: string) => void;
}

export interface LlmTurnResult {
  text: string;
  thinking: string;
  toolCalls: LlmToolCall[];
  inputTokens: number;
  outputTokens: number;
  estimatedUsage: boolean;
  ttftMs?: number;
  totalMs: number;
  thinkingMs: number;
  rateLimit?: ApiRateLimitInfo;
}

class ThinkTagSplitter {
  private inThink = false;
  private carry = '';

  push(
    chunk: string,
    onThink: (s: string) => void,
    onText: (s: string) => void
  ): void {
    let data = this.carry + chunk;
    this.carry = '';

    while (data.length > 0) {
      if (!this.inThink) {
        const openIdx = data.indexOf('<think>');
        if (openIdx !== -1) {
          if (openIdx > 0) onText(data.slice(0, openIdx));
          data = data.slice(openIdx + 7);
          this.inThink = true;
          continue;
        }
        const partial = longestPrefixSuffix(data, '<think>');
        if (partial > 0) {
          const safe = data.slice(0, data.length - partial);
          if (safe) onText(safe);
          this.carry = data.slice(data.length - partial);
          return;
        }
        onText(data);
        return;
      } else {
        const closeIdx = data.indexOf('</think>');
        if (closeIdx !== -1) {
          if (closeIdx > 0) onThink(data.slice(0, closeIdx));
          data = data.slice(closeIdx + 8);
          this.inThink = false;
          continue;
        }
        const partial = longestPrefixSuffix(data, '</think>');
        if (partial > 0) {
          const safe = data.slice(0, data.length - partial);
          if (safe) onThink(safe);
          this.carry = data.slice(data.length - partial);
          return;
        }
        onThink(data);
        return;
      }
    }
  }

  flush(onThink: (s: string) => void, onText: (s: string) => void): void {
    if (!this.carry) return;
    if (this.inThink) onThink(this.carry);
    else onText(this.carry);
    this.carry = '';
  }
}

function longestPrefixSuffix(str: string, tag: string): number {
  const maxLen = Math.min(str.length, tag.length - 1);
  for (let len = maxLen; len > 0; len--) {
    if (str.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : { value: parsed };
  } catch {
    return { raw };
  }
}

function parseBase64DataUrl(dataUrl: string): {
  mimeType: string;
  base64: string;
} {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(dataUrl);
  if (match) {
    return { mimeType: match[1], base64: match[2] };
  }
  return { mimeType: 'image/png', base64: dataUrl };
}

export async function streamLlmTurn(params: {
  provider: ProviderConfig;
  model: CatalogModel;
  sampling: SamplingSettings;
  apiKey: string;
  systemPrompt: string;
  turns: LlmConversationTurn[];
  tools: QualifiedMcpTool[];
  signal: AbortSignal;
  callbacks: StreamCallbacks;
}): Promise<LlmTurnResult> {
  if (params.provider.protocol === 'anthropic') {
    return streamAnthropic(params);
  }
  if (params.provider.protocol === 'gemini') {
    return streamGemini(params);
  }
  return streamOpenAiCompatible(params);
}

// ============================================================================
// 1. OpenAI-Compatible (Local Qwen / llama.cpp / LM Studio / OpenRouter / OpenAI)
// ============================================================================
async function streamOpenAiCompatible(params: {
  provider: ProviderConfig;
  model: CatalogModel;
  sampling: SamplingSettings;
  apiKey: string;
  systemPrompt: string;
  turns: LlmConversationTurn[];
  tools: QualifiedMcpTool[];
  signal: AbortSignal;
  callbacks: StreamCallbacks;
}): Promise<LlmTurnResult> {
  const {
    provider,
    model,
    sampling,
    apiKey,
    systemPrompt,
    turns,
    tools,
    signal,
    callbacks,
  } = params;
  const startTime = Date.now();
  let ttftMs: number | undefined;
  let thinkingStart: number | undefined;
  let thinkingEnd: number | undefined;

  const messages: any[] = [];
  if (systemPrompt.trim()) {
    messages.push({ role: 'system', content: systemPrompt });
  }

  for (const t of turns) {
    if (t.role === 'user') {
      if (t.images && t.images.length > 0 && model.supportsVision) {
        const parts: any[] = [];
        if (t.content) parts.push({ type: 'text', text: t.content });
        for (const img of t.images) {
          parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        }
        messages.push({ role: 'user', content: parts });
      } else {
        messages.push({ role: 'user', content: t.content });
      }
    } else if (t.role === 'assistant') {
      const msg: any = { role: 'assistant', content: t.content || null };
      if (t.toolCalls && t.toolCalls.length > 0) {
        msg.tool_calls = t.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.args || {}),
          },
        }));
      }
      messages.push(msg);
    } else if (t.role === 'tool') {
      messages.push({
        role: 'tool',
        tool_call_id: t.toolCallId || 'call_0',
        content: t.content || '',
      });
      if (t.images && t.images.length > 0 && model.supportsVision) {
        const parts: any[] = [
          {
            type: 'text',
            text: `[Podgląd obrazu zwróconego przez narzędzie ${t.toolName || 'MCP'}]`,
          },
        ];
        for (const img of t.images.slice(0, 3)) {
          parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        }
        messages.push({ role: 'user', content: parts });
      }
    }
  }

  const baseUrl = provider.baseUrl.replace(/\/+$/, '');
  const url = baseUrl.endsWith('/chat/completions')
    ? baseUrl
    : `${baseUrl}/chat/completions`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  if (provider.id === 'openrouter' || baseUrl.includes('openrouter.ai')) {
    headers['HTTP-Referer'] = 'https://blok-chat.local';
    headers['X-Title'] = 'Blok-Chat';
  }

  const isLocal = provider.id === 'local';
  const isOpenRouter = provider.id === 'openrouter' || baseUrl.includes('openrouter.ai');
  const level = sampling.thinkingLevel || 'medium';

  const buildBody = (includeExtras: boolean): any => {
    const body: any = {
      model: model.id,
      messages,
      stream: true,
    };
    // Sampling parameters apply ONLY to local models; cloud APIs run with their native defaults
    if (isLocal) {
      body.temperature = sampling.temperature;
      body.top_p = sampling.topP;
      if (sampling.maxOutputTokens && sampling.maxOutputTokens > 0) {
        body.max_tokens = sampling.maxOutputTokens;
      }
      if (includeExtras && sampling.topK > 0) {
        body.top_k = sampling.topK;
      }
      if (includeExtras) {
        if (level === 'off') {
          body.chat_template_kwargs = { enable_thinking: false };
        } else {
          body.chat_template_kwargs = { enable_thinking: true };
          body.reasoning_effort = level === 'max' ? 'high' : level;
        }
      }
    } else if (isOpenRouter && includeExtras) {
      if (level === 'off') {
        body.reasoning = { enabled: false };
      } else {
        body.reasoning = { effort: level === 'max' ? 'high' : level };
      }
    } else if (provider.id === 'openai' && includeExtras && level !== 'off') {
      body.reasoning_effort = level === 'max' ? 'high' : level;
    }

    if (includeExtras) {
      body.stream_options = { include_usage: true };
    }
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: t.qualifiedName,
          description: t.description || t.name,
          parameters: t.inputSchema || { type: 'object', properties: {} },
        },
      }));
      body.tool_choice = 'auto';
    }
    return body;
  };

  let res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildBody(true)),
    signal,
  });

  // Graceful retry if a server rejects stream_options / top_k / reasoning_effort / chat_template_kwargs
  if (res.status === 400 || res.status === 422) {
    const errText = await res.text();
    if (/stream_options|top_k|reasoning|chat_template|unknown|unrecognized|unsupported/i.test(errText)) {
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildBody(false)),
        signal,
      });
    } else {
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 500)}`);
    }
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`HTTP ${res.status} (${url}): ${errText.slice(0, 600)}`);
  }

  let text = '';
  let thinking = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let hasServerUsage = false;

  const toolCallsAcc = new Map<
    number,
    { id: string; name: string; argsRaw: string }
  >();
  const splitter = new ThinkTagSplitter();

  const emitThink = (chunk: string) => {
    if (!chunk) return;
    const now = Date.now();
    if (ttftMs === undefined) ttftMs = now - startTime;
    if (thinkingStart === undefined) thinkingStart = now;
    thinkingEnd = now;
    thinking += chunk;
    callbacks.onThinkingDelta(chunk);
  };

  const emitText = (chunk: string) => {
    if (!chunk) return;
    if (ttftMs === undefined) ttftMs = Date.now() - startTime;
    text += chunk;
    callbacks.onTextDelta(chunk);
  };

  await readSseStream(res, signal, (dataStr) => {
    if (dataStr === '[DONE]') return;
    let payload: any;
    try {
      payload = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (payload.usage) {
      const pt = payload.usage.prompt_tokens ?? payload.usage.input_tokens;
      const ct = payload.usage.completion_tokens ?? payload.usage.output_tokens;
      if (typeof pt === 'number' || typeof ct === 'number') {
        inputTokens = pt || 0;
        outputTokens = ct || 0;
        hasServerUsage = true;
      }
    }

    const choice = payload.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || choice.message || {};

    const reasoningChunk =
      delta.reasoning_content ?? delta.reasoning ?? delta.thought;
    if (typeof reasoningChunk === 'string' && reasoningChunk.length > 0) {
      emitThink(reasoningChunk);
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (model.supportsThinking) {
        splitter.push(delta.content, emitThink, emitText);
      } else {
        emitText(delta.content);
      }
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const cur = toolCallsAcc.get(idx) || {
          id: tc.id || `call_${idx}_${Date.now()}`,
          name: '',
          argsRaw: '',
        };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (typeof tc.function?.arguments === 'string') {
          cur.argsRaw += tc.function.arguments;
        }
        toolCallsAcc.set(idx, cur);
        if (ttftMs === undefined) ttftMs = Date.now() - startTime;
      }
    }
  });

  splitter.flush(emitThink, emitText);

  const toolCalls: LlmToolCall[] = Array.from(toolCallsAcc.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => Boolean(tc.name))
    .map(([, tc]) => ({
      id: tc.id,
      name: tc.name,
      args: safeParseJsonObject(tc.argsRaw),
    }));

  if (!hasServerUsage) {
    inputTokens = estimateTokens(
      systemPrompt +
        JSON.stringify(messages) +
        (tools.length ? JSON.stringify(tools.map((t) => t.inputSchema)) : '')
    );
    outputTokens = estimateTokens(
      text + thinking + JSON.stringify(toolCalls)
    );
  }

  return {
    text,
    thinking,
    toolCalls,
    inputTokens,
    outputTokens,
    estimatedUsage: !hasServerUsage,
    ttftMs,
    totalMs: Date.now() - startTime,
    thinkingMs:
      thinkingStart !== undefined && thinkingEnd !== undefined
        ? Math.max(0, thinkingEnd - thinkingStart)
        : 0,
  };
}

// ============================================================================
// 2. Anthropic (Claude Messages API)
// ============================================================================
async function streamAnthropic(params: {
  provider: ProviderConfig;
  model: CatalogModel;
  sampling: SamplingSettings;
  apiKey: string;
  systemPrompt: string;
  turns: LlmConversationTurn[];
  tools: QualifiedMcpTool[];
  signal: AbortSignal;
  callbacks: StreamCallbacks;
}): Promise<LlmTurnResult> {
  const {
    provider,
    model,
    sampling,
    apiKey,
    systemPrompt,
    turns,
    tools,
    signal,
    callbacks,
  } = params;
  if (!apiKey) {
    throw new Error(
      'Brak klucza Anthropic API. Kliknij Ustawienia modeli w Blok-Chat i dodaj klucz API dla Anthropic.'
    );
  }

  const startTime = Date.now();
  let ttftMs: number | undefined;
  let thinkingStart: number | undefined;
  let thinkingEnd: number | undefined;

  const messages: any[] = [];
  for (const t of turns) {
    if (t.role === 'user') {
      const blocks: any[] = [];
      if (t.images && t.images.length > 0) {
        for (const img of t.images) {
          const { mimeType, base64 } = parseBase64DataUrl(img.dataUrl);
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: mimeType, data: base64 },
          });
        }
      }
      if (t.content) {
        blocks.push({ type: 'text', text: t.content });
      }
      messages.push({ role: 'user', content: blocks });
    } else if (t.role === 'assistant') {
      const blocks: any[] = [];
      if (t.content) blocks.push({ type: 'text', text: t.content });
      if (t.toolCalls) {
        for (const tc of t.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.args || {},
          });
        }
      }
      if (blocks.length > 0) {
        messages.push({ role: 'assistant', content: blocks });
      }
    } else if (t.role === 'tool') {
      const contentBlocks: any[] = [];
      if (t.content) contentBlocks.push({ type: 'text', text: t.content });
      if (t.images && t.images.length > 0) {
        for (const img of t.images.slice(0, 3)) {
          const { mimeType, base64 } = parseBase64DataUrl(img.dataUrl);
          contentBlocks.push({
            type: 'image',
            source: { type: 'base64', media_type: mimeType, data: base64 },
          });
        }
      }
      const toolResultBlock = {
        type: 'tool_result',
        tool_use_id: t.toolCallId || 'tool_0',
        content: contentBlocks.length > 0 ? contentBlocks : '(ok)',
      };
      const prev = messages[messages.length - 1];
      if (
        prev &&
        prev.role === 'user' &&
        Array.isArray(prev.content) &&
        prev.content[0]?.type === 'tool_result'
      ) {
        prev.content.push(toolResultBlock);
      } else {
        messages.push({ role: 'user', content: [toolResultBlock] });
      }
    }
  }

  const baseUrl = (provider.baseUrl || 'https://api.anthropic.com/v1').replace(
    /\/+$/,
    ''
  );
  const url = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`;

  // Cloud API (Anthropic): runs with native API defaults (no custom local temp/top_p/top_k overrides)
  const resolvedMaxTokens = model.maxOutputTokens || 64000;

  const buildBody = (maxTok: number) => {
    const body: any = {
      model: model.id,
      max_tokens: maxTok,
      messages,
      stream: true,
    };
    if (systemPrompt.trim()) {
      body.system = systemPrompt;
    }
    const thinkBudget = thinkingBudgetForLevel(sampling.thinkingLevel || 'medium');
    if (model.supportsThinking && thinkBudget >= 1024) {
      const budget = Math.min(thinkBudget, Math.max(1024, maxTok - 1024));
      body.thinking = { type: 'enabled', budget_tokens: budget };
    }
    if (tools.length > 0) {
      body.tools = tools.map((t) => ({
        name: t.qualifiedName,
        description: t.description || t.name,
        input_schema: t.inputSchema || { type: 'object', properties: {} },
      }));
    }
    return body;
  };

  let res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(buildBody(resolvedMaxTokens)),
    signal,
  });

  // Fallback if an older Claude model caps max_tokens lower (e.g. 8192 / 16384)
  if (res.status === 400 && resolvedMaxTokens > 8192) {
    const errText = await res.text();
    if (/max_tokens/i.test(errText)) {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(buildBody(8192)),
        signal,
      });
    } else {
      throw new Error(`Anthropic HTTP 400: ${errText.slice(0, 600)}`);
    }
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic HTTP ${res.status}: ${errText.slice(0, 600)}`);
  }

  const rateLimit = parseAnthropicRateLimitHeaders(res.headers);

  let text = '';
  let thinking = '';
  let inputTokens = 0;
  let outputTokens = 0;
  const toolBlocks = new Map<
    number,
    { id: string; name: string; argsRaw: string }
  >();

  await readSseStream(res, signal, (dataStr) => {
    let ev: any;
    try {
      ev = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (ev.type === 'message_start' && ev.message?.usage) {
      inputTokens =
        (ev.message.usage.input_tokens || 0) +
        (ev.message.usage.cache_read_input_tokens || 0) +
        (ev.message.usage.cache_creation_input_tokens || 0);
    } else if (ev.type === 'message_delta' && ev.usage) {
      outputTokens = ev.usage.output_tokens || outputTokens;
    } else if (ev.type === 'content_block_start' && ev.content_block) {
      if (ev.content_block.type === 'tool_use') {
        toolBlocks.set(ev.index, {
          id: ev.content_block.id,
          name: ev.content_block.name,
          argsRaw: '',
        });
      }
    } else if (ev.type === 'content_block_delta' && ev.delta) {
      if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
        const now = Date.now();
        if (ttftMs === undefined) ttftMs = now - startTime;
        if (thinkingStart === undefined) thinkingStart = now;
        thinkingEnd = now;
        thinking += ev.delta.thinking;
        callbacks.onThinkingDelta(ev.delta.thinking);
      } else if (ev.delta.type === 'text_delta' && ev.delta.text) {
        if (ttftMs === undefined) ttftMs = Date.now() - startTime;
        text += ev.delta.text;
        callbacks.onTextDelta(ev.delta.text);
      } else if (
        ev.delta.type === 'input_json_delta' &&
        typeof ev.delta.partial_json === 'string'
      ) {
        const blk = toolBlocks.get(ev.index);
        if (blk) blk.argsRaw += ev.delta.partial_json;
      }
    } else if (ev.type === 'error') {
      throw new Error(ev.error?.message || JSON.stringify(ev));
    }
  });

  const toolCalls: LlmToolCall[] = Array.from(toolBlocks.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, blk]) => ({
      id: blk.id,
      name: blk.name,
      args: safeParseJsonObject(blk.argsRaw),
    }));

  return {
    text,
    thinking,
    toolCalls,
    inputTokens,
    outputTokens,
    estimatedUsage: inputTokens === 0 && outputTokens === 0,
    ttftMs,
    totalMs: Date.now() - startTime,
    thinkingMs:
      thinkingStart !== undefined && thinkingEnd !== undefined
        ? Math.max(0, thinkingEnd - thinkingStart)
        : 0,
    rateLimit,
  };
}

function parseAnthropicRateLimitHeaders(
  headers: Headers
): ApiRateLimitInfo | undefined {
  const num = (k: string) => {
    const v = headers.get(k);
    if (v === null) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const info: ApiRateLimitInfo = {
    requestsLimit: num('anthropic-ratelimit-requests-limit'),
    requestsRemaining: num('anthropic-ratelimit-requests-remaining'),
    requestsReset: headers.get('anthropic-ratelimit-requests-reset') || undefined,
    tokensLimit:
      num('anthropic-ratelimit-tokens-limit') ??
      num('anthropic-ratelimit-input-tokens-limit'),
    tokensRemaining:
      num('anthropic-ratelimit-tokens-remaining') ??
      num('anthropic-ratelimit-input-tokens-remaining'),
    tokensReset:
      headers.get('anthropic-ratelimit-tokens-reset') ||
      headers.get('anthropic-ratelimit-input-tokens-reset') ||
      undefined,
    updatedAt: Date.now(),
  };
  if (info.requestsLimit === undefined && info.tokensLimit === undefined) {
    return undefined;
  }
  return info;
}

// ============================================================================
// 3. Google Gemini API
// ============================================================================
function sanitizeSchemaForGemini(schema: any): any {
  if (!schema || typeof schema !== 'object') return { type: 'OBJECT' };
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);

  const out: any = {};
  const allowed = [
    'type',
    'description',
    'enum',
    'items',
    'properties',
    'required',
  ];
  for (const key of allowed) {
    if (schema[key] === undefined) continue;
    if (key === 'type') {
      const t = Array.isArray(schema.type)
        ? schema.type.find((x: string) => x !== 'null') || 'string'
        : schema.type;
      out.type = String(t).toUpperCase();
    } else if (key === 'properties' && typeof schema.properties === 'object') {
      out.properties = {};
      for (const [pk, pv] of Object.entries(schema.properties)) {
        out.properties[pk] = sanitizeSchemaForGemini(pv);
      }
    } else if (key === 'items') {
      out.items = sanitizeSchemaForGemini(schema.items);
    } else {
      out[key] = schema[key];
    }
  }
  if (!out.type) out.type = 'OBJECT';
  return out;
}

async function streamGemini(params: {
  provider: ProviderConfig;
  model: CatalogModel;
  sampling: SamplingSettings;
  apiKey: string;
  systemPrompt: string;
  turns: LlmConversationTurn[];
  tools: QualifiedMcpTool[];
  signal: AbortSignal;
  callbacks: StreamCallbacks;
}): Promise<LlmTurnResult> {
  const {
    provider,
    model,
    sampling,
    apiKey,
    systemPrompt,
    turns,
    tools,
    signal,
    callbacks,
  } = params;
  if (!apiKey) {
    throw new Error(
      'Brak klucza Google Gemini API. Kliknij Ustawienia modeli w Blok-Chat i wklej klucz z Google AI Studio.'
    );
  }

  const startTime = Date.now();
  let ttftMs: number | undefined;
  let thinkingStart: number | undefined;
  let thinkingEnd: number | undefined;

  const contents: any[] = [];
  for (const t of turns) {
    if (t.role === 'user') {
      const parts: any[] = [];
      if (t.content) parts.push({ text: t.content });
      if (t.images && t.images.length > 0) {
        for (const img of t.images) {
          const { mimeType, base64 } = parseBase64DataUrl(img.dataUrl);
          parts.push({ inlineData: { mimeType, data: base64 } });
        }
      }
      contents.push({ role: 'user', parts });
    } else if (t.role === 'assistant') {
      const parts: any[] = [];
      if (t.content) parts.push({ text: t.content });
      if (t.toolCalls) {
        for (const tc of t.toolCalls) {
          parts.push({ functionCall: { name: tc.name, args: tc.args || {} } });
        }
      }
      if (parts.length > 0) contents.push({ role: 'model', parts });
    } else if (t.role === 'tool') {
      const parts: any[] = [
        {
          functionResponse: {
            name: t.toolName || 'tool',
            response: { output: t.content || '' },
          },
        },
      ];
      if (t.images && t.images.length > 0) {
        for (const img of t.images.slice(0, 3)) {
          const { mimeType, base64 } = parseBase64DataUrl(img.dataUrl);
          parts.push({ inlineData: { mimeType, data: base64 } });
        }
      }
      contents.push({ role: 'user', parts });
    }
  }

  const baseUrl = (
    provider.baseUrl || 'https://generativelanguage.googleapis.com/v1beta'
  ).replace(/\/+$/, '');
  const cleanModelId = model.id.replace(/^models\//, '');
  const url = `${baseUrl}/models/${encodeURIComponent(cleanModelId)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

  // Cloud API (Google Gemini): runs with native API defaults + selected thinking level
  const body: any = { contents };
  const gemBudget = thinkingBudgetForLevel(sampling.thinkingLevel || 'medium');
  if (model.supportsThinking) {
    if (gemBudget === 0) {
      body.generationConfig = {
        thinkingConfig: { thinkingBudget: 0, includeThoughts: false },
      };
    } else {
      body.generationConfig = {
        thinkingConfig: { thinkingBudget: gemBudget, includeThoughts: true },
      };
    }
  }
  if (systemPrompt.trim()) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }
  if (tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.qualifiedName,
          description: t.description || t.name,
          parameters: sanitizeSchemaForGemini(t.inputSchema),
        })),
      },
    ];
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 600)}`);
  }

  let text = '';
  let thinking = '';
  let inputTokens = 0;
  let outputTokens = 0;
  const toolCalls: LlmToolCall[] = [];

  await readSseStream(res, signal, (dataStr) => {
    let payload: any;
    try {
      payload = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (payload.usageMetadata) {
      inputTokens = payload.usageMetadata.promptTokenCount || inputTokens;
      outputTokens =
        (payload.usageMetadata.candidatesTokenCount || 0) +
          (payload.usageMetadata.thoughtsTokenCount || 0) || outputTokens;
    }

    const parts = payload.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return;

    for (const part of parts) {
      if (part.thought && typeof part.text === 'string') {
        const now = Date.now();
        if (ttftMs === undefined) ttftMs = now - startTime;
        if (thinkingStart === undefined) thinkingStart = now;
        thinkingEnd = now;
        thinking += part.text;
        callbacks.onThinkingDelta(part.text);
      } else if (typeof part.text === 'string' && part.text.length > 0) {
        if (ttftMs === undefined) ttftMs = Date.now() - startTime;
        text += part.text;
        callbacks.onTextDelta(part.text);
      } else if (part.functionCall) {
        if (ttftMs === undefined) ttftMs = Date.now() - startTime;
        toolCalls.push({
          id: `gem_${Date.now()}_${toolCalls.length}`,
          name: String(part.functionCall.name),
          args:
            part.functionCall.args && typeof part.functionCall.args === 'object'
              ? part.functionCall.args
              : {},
        });
      }
    }
  });

  return {
    text,
    thinking,
    toolCalls,
    inputTokens,
    outputTokens,
    estimatedUsage: inputTokens === 0 && outputTokens === 0,
    ttftMs,
    totalMs: Date.now() - startTime,
    thinkingMs:
      thinkingStart !== undefined && thinkingEnd !== undefined
        ? Math.max(0, thinkingEnd - thinkingStart)
        : 0,
  };
}

// ============================================================================
// Live Model Catalog Fetcher (Local, Anthropic, Google Gemini, OpenRouter, OpenAI)
// Uses direct vendor API when API key is configured, and falls back to the
// public OpenRouter live model registry (no key needed!) so the latest models
// are ALWAYS pulled even before entering an API key.
// ============================================================================
let publicCatalogCache: { fetchedAt: number; rows: any[] } | null = null;

async function fetchPublicOpenRouterRows(apiKey?: string): Promise<any[]> {
  if (
    publicCatalogCache &&
    Date.now() - publicCatalogCache.fetchedAt < 5 * 60 * 1000
  ) {
    return publicCatalogCache.rows;
  }
  const headers: Record<string, string> = {};
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  const res = await fetch('https://openrouter.ai/api/v1/models', {
    headers,
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`Publiczny katalog modeli HTTP ${res.status}`);
  }
  const json: any = await res.json();
  const rows: any[] = Array.isArray(json?.data) ? json.data : [];
  publicCatalogCache = { fetchedAt: Date.now(), rows };
  return rows;
}

function mapOpenRouterRow(
  providerId: ProviderConfig['id'],
  m: any,
  stripVendorPrefix: boolean
): CatalogModel {
  const fullId = String(m.id);
  const id = stripVendorPrefix ? fullId.replace(/^[^/]+\//, '') : fullId;
  const cleanName = String(m.name || id).replace(/^[^:]+:\s*/, '');
  const pIn = Number(m.pricing?.prompt || 0) * 1_000_000;
  const pOut = Number(m.pricing?.completion || 0) * 1_000_000;
  return makeModel(providerId, id, cleanName, {
    contextWindow: Number(m.context_length) || 131072,
    maxOutputTokens: Number(m.top_provider?.max_completion_tokens) || undefined,
    supportsVision: true,
    supportsThinking: true,
    inputPricePerMillion: Number.isFinite(pIn) ? Number(pIn.toFixed(4)) : 0,
    outputPricePerMillion: Number.isFinite(pOut) ? Number(pOut.toFixed(4)) : 0,
  });
}

export async function fetchProviderLatestModels(
  provider: ProviderConfig,
  apiKey: string
): Promise<CatalogModel[]> {
  const baseUrl = provider.baseUrl
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/, '');

  if (provider.id === 'anthropic') {
    if (apiKey) {
      const res = await fetch(`${baseUrl}/models?limit=50`, {
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const json: any = await res.json();
        const list: any[] = Array.isArray(json?.data) ? json.data : [];
        if (list.length > 0) {
          return list
            .filter((m) => m?.id)
            .slice(0, 15)
            .map((m) =>
              makeModel(
                'anthropic',
                String(m.id),
                String(m.display_name || m.id),
                {
                  contextWindow: 1000000,
                  maxOutputTokens: 64000,
                  supportsVision: true,
                  supportsThinking: true,
                  inputPricePerMillion: /opus/i.test(m.id)
                    ? 15
                    : /haiku/i.test(m.id)
                      ? 0.8
                      : 3,
                  outputPricePerMillion: /opus/i.test(m.id)
                    ? 75
                    : /haiku/i.test(m.id)
                      ? 4
                      : 15,
                }
              )
            );
        }
      }
    }
    // Live public catalog sync (works even without API key!)
    const rows = await fetchPublicOpenRouterRows();
    return rows
      .filter(
        (m) =>
          typeof m?.id === 'string' &&
          m.id.startsWith('anthropic/claude-') &&
          !m.id.includes(':')
      )
      .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
      .slice(0, 12)
      .map((m) => mapOpenRouterRow('anthropic', m, true));
  }

  if (provider.id === 'google') {
    if (apiKey) {
      const res = await fetch(
        `${baseUrl}/models?pageSize=100&key=${encodeURIComponent(apiKey)}`,
        { signal: AbortSignal.timeout(10_000) }
      );
      if (res.ok) {
        const json: any = await res.json();
        const list: any[] = Array.isArray(json?.models) ? json.models : [];
        const mapped = list
          .filter(
            (m) =>
              typeof m?.name === 'string' &&
              /gemini/i.test(m.name) &&
              !/embedding|aqa|vision-001|1\.0|1\.5|nano-banana|image/i.test(
                m.name
              ) &&
              Array.isArray(m.supportedGenerationMethods) &&
              m.supportedGenerationMethods.includes('generateContent')
          )
          .map((m) => {
            const id = String(m.name).replace(/^models\//, '');
            return makeModel('google', id, String(m.displayName || id), {
              contextWindow: Number(m.inputTokenLimit) || 1048576,
              maxOutputTokens: Number(m.outputTokenLimit) || undefined,
              supportsVision: true,
              supportsThinking: true,
            });
          })
          .sort((a, b) => b.id.localeCompare(a.id))
          .slice(0, 15);
        if (mapped.length > 0) return mapped;
      }
    }
    // Live public catalog sync (works even without API key!)
    const rows = await fetchPublicOpenRouterRows();
    return rows
      .filter(
        (m) =>
          typeof m?.id === 'string' &&
          m.id.startsWith('google/gemini-') &&
          !m.id.includes(':') &&
          !/nano-banana|image|gemma|embedding/i.test(m.id)
      )
      .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
      .slice(0, 12)
      .map((m) => mapOpenRouterRow('google', m, true));
  }

  if (provider.id === 'openrouter') {
    const rows = await fetchPublicOpenRouterRows(apiKey);
    const preferredVendors =
      /^(anthropic\/claude-|google\/gemini-|openai\/(gpt-|o3|o4)|qwen\/qwen|deepseek\/deepseek)/i;
    return rows
      .filter(
        (m) =>
          typeof m?.id === 'string' &&
          preferredVendors.test(m.id) &&
          !m.id.includes(':') &&
          !/nano-banana|image|embedding|audio/i.test(m.id)
      )
      .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
      .slice(0, 35)
      .map((m) => mapOpenRouterRow('openrouter', m, false));
  }

  if (provider.id === 'openai' && !apiKey) {
    const rows = await fetchPublicOpenRouterRows();
    return rows
      .filter(
        (m) =>
          typeof m?.id === 'string' &&
          /^openai\/(gpt-|o3|o4)/i.test(m.id) &&
          !m.id.includes(':') &&
          !/audio|realtime|image|tts|whisper/i.test(m.id)
      )
      .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0))
      .slice(0, 12)
      .map((m) => mapOpenRouterRow('openai', m, true));
  }

  // Local OpenAI-compatible server OR official OpenAI with API key
  const headers: Record<string, string> = {};
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
  const res = await fetch(`${baseUrl}/models`, {
    headers,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(`${provider.vendorLabel} /models HTTP ${res.status}`);
  }
  const json: any = await res.json();
  const list: any[] = Array.isArray(json?.data) ? json.data : [];
  return list
    .filter((m) => m?.id)
    .filter((m) =>
      provider.id === 'openai'
        ? /^(gpt-|o1|o3|o4|chatgpt)/i.test(String(m.id))
        : true
    )
    .map((m) => {
      const id = String(m.id);
      return makeModel(provider.id, id, id, {
        contextWindow:
          Number(m.max_context_length || m.context_length) || 131072,
        supportsVision: true,
        supportsThinking: true,
      });
    });
}

async function readSseStream(
  res: Response,
  signal: AbortSignal,
  onEventData: (data: string) => void
): Promise<void> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    while (true) {
      if (signal.aborted) break;
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
        buffer = buffer.slice(nlIdx + 1);
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data) onEventData(data);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
