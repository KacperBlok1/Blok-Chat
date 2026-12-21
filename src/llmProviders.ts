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

export type AnthropicThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

export interface LlmToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  parseError?: string;
  thoughtSignature?: string;
}

export interface LlmConversationTurn {
  role: 'user' | 'assistant' | 'tool';
  content: string;
  thinking?: string;
  anthropicThinkingBlocks?: AnthropicThinkingBlock[];
  images?: ImageAttachment[];
  toolCalls?: LlmToolCall[];
  toolCallId?: string;
  toolName?: string;
}

export interface StreamCallbacks {
  onThinkingDelta: (delta: string) => void;
  onTextDelta: (delta: string) => void;
  /**
   * Fired when a server template pre-filled `<think>` in the prompt so the stream
   * started without `<think>` and later emitted a standalone `</think>`.
   */
  onReclassifyTextAsThinking?: (recoveredThinking: string) => void;
}

export interface LlmTurnResult {
  text: string;
  thinking: string;
  anthropicThinkingBlocks?: AnthropicThinkingBlock[];
  stopReason?: string;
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
  private sawExplicitOpen = false;
  private carry = '';

  push(
    chunk: string,
    onThink: (s: string) => void,
    onText: (s: string) => void,
    onStandaloneClose?: (tailBeforeClose: string) => void
  ): void {
    let data = this.carry + chunk;
    this.carry = '';

    while (data.length > 0) {
      if (!this.inThink) {
        const openIdx = data.indexOf('<think>');
        const closeIdx = data.indexOf('</think>');

        // Handle Jinja templates that prefill `<think>\n` in the prompt so stream emits `...thoughts...</think>answer`
        if (
          !this.sawExplicitOpen &&
          closeIdx !== -1 &&
          (openIdx === -1 || closeIdx < openIdx)
        ) {
          const beforeClose = data.slice(0, closeIdx);
          if (onStandaloneClose) {
            onStandaloneClose(beforeClose);
          } else if (beforeClose) {
            onThink(beforeClose);
          }
          data = data.slice(closeIdx + 8);
          this.sawExplicitOpen = true;
          this.inThink = false;
          continue;
        }

        if (openIdx !== -1) {
          if (openIdx > 0) onText(data.slice(0, openIdx));
          data = data.slice(openIdx + 7);
          this.sawExplicitOpen = true;
          this.inThink = true;
          continue;
        }
        const partialOpen = longestPrefixSuffix(data, '<think>');
        const partialClose = !this.sawExplicitOpen
          ? longestPrefixSuffix(data, '</think>')
          : 0;
        const partial = Math.max(partialOpen, partialClose);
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

function parseToolArgsObject(
  raw: string,
  truncatedByLength = false
): { args: Record<string, unknown>; parseError?: string } {
  if (!raw || !raw.trim()) {
    if (truncatedByLength) {
      return {
        args: {},
        parseError:
          'Odpowiedź modelu została ucięta przez limit tokenów wyjściowych (max_tokens) przed wygenerowaniem argumentów narzędzia.',
      };
    }
    return { args: {} };
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { args: parsed };
    }
    return {
      args: { value: parsed },
      parseError:
        'Argumenty narzędzia muszą być obiektem JSON (klucz-wartość), a nie tablicą lub wartością prostą.',
    };
  } catch (err: any) {
    return {
      args: { _raw: raw.slice(0, 1200) },
      parseError: truncatedByLength
        ? 'Odpowiedź została ucięta w połowie JSON-a przez limit tokenów wyjściowych (max_tokens). Podziel operację na mniejsze kroki.'
        : `Uszkodzony JSON argumentów narzędzia: ${err?.message || 'parse error'}`,
    };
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

interface OpenAiExtraFlags {
  topK: boolean;
  chatTemplateKwargs: boolean;
  reasoning: boolean;
  streamUsage: boolean;
}

const openAiSupportedFlagsCache = new Map<string, OpenAiExtraFlags>();

export function clearOpenAiFlagsCache(): void {
  openAiSupportedFlagsCache.clear();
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

  const pendingToolImageBatches: Array<{
    toolName: string;
    images: ImageAttachment[];
  }> = [];

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t.role === 'user') {
      if (t.images && t.images.length > 0 && model.supportsVision) {
        const parts: any[] = [];
        if (t.content) parts.push({ type: 'text', text: t.content });
        for (const img of t.images) {
          parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
        }
        messages.push({ role: 'user', content: parts });
      } else {
        messages.push({ role: 'user', content: t.content || '' });
      }
    } else if (t.role === 'assistant') {
      const hasToolCalls = Boolean(t.toolCalls && t.toolCalls.length > 0);
      const msg: any = {
        role: 'assistant',
        content: t.content ? t.content : hasToolCalls ? null : '',
      };
      if (
        t.thinking &&
        hasToolCalls &&
        (provider.id === 'local' || /deepseek|qwen/i.test(model.id))
      ) {
        msg.reasoning_content = t.thinking;
      }
      if (hasToolCalls && t.toolCalls) {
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
        pendingToolImageBatches.push({
          toolName: t.toolName || 'MCP',
          images: t.images.slice(0, 3),
        });
      }
      // Emit buffered tool images ONLY after the entire consecutive tool_calls batch completes
      const nextTurn = turns[i + 1];
      if ((!nextTurn || nextTurn.role !== 'tool') && pendingToolImageBatches.length > 0) {
        const parts: any[] = [];
        for (const batch of pendingToolImageBatches) {
          parts.push({
            type: 'text',
            text: `[Podgląd obrazu zwróconego przez narzędzie ${batch.toolName}]`,
          });
          for (const img of batch.images) {
            parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
          }
        }
        pendingToolImageBatches.length = 0;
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
  const flagCacheKey = `${provider.id}::${baseUrl}`;

  const buildBody = (flags: OpenAiExtraFlags): any => {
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
      if (flags.topK && sampling.topK > 0) {
        body.top_k = sampling.topK;
      }
      if (flags.chatTemplateKwargs) {
        body.chat_template_kwargs = { enable_thinking: level !== 'off' };
      }
      if (flags.reasoning && level !== 'off') {
        body.reasoning_effort = level === 'max' ? 'high' : level;
      }
    } else if (isOpenRouter && flags.reasoning) {
      if (level === 'off') {
        body.reasoning = { enabled: false };
      } else {
        body.reasoning = { effort: level === 'max' ? 'high' : level };
      }
    } else if (provider.id === 'openai' && flags.reasoning && level !== 'off') {
      body.reasoning_effort = level === 'max' ? 'high' : level;
    }

    if (flags.streamUsage) {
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

  const cachedFlags = openAiSupportedFlagsCache.get(flagCacheKey);
  let activeFlags: OpenAiExtraFlags = cachedFlags
    ? { ...cachedFlags }
    : {
        topK: true,
        chatTemplateKwargs: true,
        reasoning: true,
        streamUsage: true,
      };

  let res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildBody(activeFlags)),
    signal,
  });

  // Selective graceful retry: disable ONLY the rejected non-standard parameters first
  // and cache the working flag set per baseUrl so subsequent turns have zero wasted 400 retries!
  if (res.status === 400 || res.status === 422) {
    const errText = await res.text();
    if (/stream_options|top_k|reasoning|chat_template|unknown|unrecognized|unsupported|extra_forbidden/i.test(errText)) {
      const mentionsSpecific =
        /stream_options|top_k|reasoning_effort|\breasoning\b|chat_template_kwargs|chat_template/i.test(
          errText
        );
      const retryFlags: OpenAiExtraFlags = mentionsSpecific
        ? {
            topK: activeFlags.topK && !/top_k/i.test(errText),
            chatTemplateKwargs:
              activeFlags.chatTemplateKwargs && !/chat_template/i.test(errText),
            reasoning: activeFlags.reasoning && !/reasoning/i.test(errText),
            streamUsage:
              activeFlags.streamUsage && !/stream_options/i.test(errText),
          }
        : {
            topK: false,
            chatTemplateKwargs: false,
            reasoning: false,
            streamUsage: false,
          };

      activeFlags = retryFlags;
      res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(buildBody(activeFlags)),
        signal,
      });

      // Second-chance bare fallback if selective retry still hit another unsupported extension field
      if (
        (res.status === 400 || res.status === 422) &&
        (activeFlags.topK ||
          activeFlags.chatTemplateKwargs ||
          activeFlags.reasoning ||
          activeFlags.streamUsage)
      ) {
        const errText2 = await res.text();
        if (/stream_options|top_k|reasoning|chat_template|unknown|unrecognized|unsupported|extra_forbidden/i.test(errText2)) {
          activeFlags = {
            topK: false,
            chatTemplateKwargs: false,
            reasoning: false,
            streamUsage: false,
          };
          res = await fetch(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(buildBody(activeFlags)),
            signal,
          });
        } else {
          throw new Error(`HTTP ${res.status}: ${errText2.slice(0, 500)}`);
        }
      }
    } else {
      throw new Error(`HTTP ${res.status}: ${errText.slice(0, 500)}`);
    }
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`HTTP ${res.status} (${url}): ${errText.slice(0, 600)}`);
  }

  openAiSupportedFlagsCache.set(flagCacheKey, { ...activeFlags });

  let text = '';
  let thinking = '';
  let stopReason: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  let hasServerUsage = false;

  const toolCallsAcc = new Map<
    number,
    { id: string; name: string; argsRaw: string }
  >();
  let lastAutoToolIdx = -1;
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

  const handleStandaloneThinkClose = (tailBeforeClose: string) => {
    const now = Date.now();
    if (thinkingStart === undefined) thinkingStart = startTime;
    thinkingEnd = now;
    const recovered = text + tailBeforeClose;
    text = '';
    if (recovered) {
      thinking += recovered;
      if (callbacks.onReclassifyTextAsThinking) {
        callbacks.onReclassifyTextAsThinking(thinking);
      } else if (tailBeforeClose) {
        callbacks.onThinkingDelta(tailBeforeClose);
      }
    }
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
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      stopReason = choice.finish_reason;
    }
    const isFullMessageChunk = !choice.delta && Boolean(choice.message);
    const delta = choice.delta || choice.message || {};

    const reasoningChunk =
      delta.reasoning_content ?? delta.reasoning ?? delta.thought;
    if (typeof reasoningChunk === 'string' && reasoningChunk.length > 0) {
      if (!isFullMessageChunk || !thinking) {
        emitThink(reasoningChunk);
      }
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      if (!isFullMessageChunk || !text) {
        if (model.supportsThinking) {
          splitter.push(
            delta.content,
            emitThink,
            emitText,
            handleStandaloneThinkClose
          );
        } else {
          emitText(delta.content);
        }
      }
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        let idx: number;
        if (typeof tc.index === 'number') {
          idx = tc.index;
          lastAutoToolIdx = idx;
        } else if (tc.id) {
          let existingIdx = -1;
          for (const [k, v] of toolCallsAcc.entries()) {
            if (v.id === tc.id) {
              existingIdx = k;
              break;
            }
          }
          if (existingIdx !== -1) {
            idx = existingIdx;
          } else {
            idx = toolCallsAcc.size;
          }
          lastAutoToolIdx = idx;
        } else {
          idx = lastAutoToolIdx >= 0 ? lastAutoToolIdx : 0;
          lastAutoToolIdx = idx;
        }

        const cur = toolCallsAcc.get(idx) || {
          id: tc.id || `call_${idx}_${Date.now()}`,
          name: '',
          argsRaw: '',
        };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) {
          if (!cur.name || isFullMessageChunk) {
            cur.name = tc.function.name;
          } else if (tc.function.name !== cur.name) {
            cur.name += tc.function.name;
          }
        }
        if (typeof tc.function?.arguments === 'string') {
          if (isFullMessageChunk && cur.argsRaw) {
            // Do not duplicate arguments if server echoes full message in final usage chunk
          } else {
            cur.argsRaw += tc.function.arguments;
          }
        }
        toolCallsAcc.set(idx, cur);
        if (ttftMs === undefined) ttftMs = Date.now() - startTime;
      }
    }
  });

  splitter.flush(emitThink, emitText);

  const truncatedByLength = stopReason === 'length';
  const toolCalls: LlmToolCall[] = Array.from(toolCallsAcc.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, tc]) => Boolean(tc.name))
    .map(([, tc]) => {
      const { args, parseError } = parseToolArgsObject(
        tc.argsRaw,
        truncatedByLength
      );
      return {
        id: tc.id,
        name: tc.name,
        args,
        parseError,
      };
    });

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
    stopReason,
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

  const rawMessages: any[] = [];
  const thinkBudget = thinkingBudgetForLevel(sampling.thinkingLevel || 'medium');
  const thinkingEnabledForRequest = model.supportsThinking && thinkBudget >= 1024;

  for (const t of turns) {
    if (t.role === 'user') {
      const blocks: any[] = [];
      if (t.images && t.images.length > 0 && model.supportsVision) {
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
      if (blocks.length > 0) {
        rawMessages.push({ role: 'user', content: blocks });
      }
    } else if (t.role === 'assistant') {
      const blocks: any[] = [];
      if (
        thinkingEnabledForRequest &&
        t.anthropicThinkingBlocks &&
        t.anthropicThinkingBlocks.length > 0
      ) {
        for (const tb of t.anthropicThinkingBlocks) {
          if (tb.type === 'thinking' && tb.signature) {
            blocks.push({
              type: 'thinking',
              thinking: tb.thinking,
              signature: tb.signature,
            });
          } else if (tb.type === 'redacted_thinking' && tb.data) {
            blocks.push({
              type: 'redacted_thinking',
              data: tb.data,
            });
          }
        }
      }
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
        rawMessages.push({ role: 'assistant', content: blocks });
      }
    } else if (t.role === 'tool') {
      const contentBlocks: any[] = [];
      if (t.content) contentBlocks.push({ type: 'text', text: t.content });
      if (t.images && t.images.length > 0 && model.supportsVision) {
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
      const prev = rawMessages[rawMessages.length - 1];
      if (
        prev &&
        prev.role === 'user' &&
        Array.isArray(prev.content) &&
        prev.content[0]?.type === 'tool_result'
      ) {
        prev.content.push(toolResultBlock);
      } else {
        rawMessages.push({ role: 'user', content: [toolResultBlock] });
      }
    }
  }

  // Defensive merge of any adjacent same-role turns to guarantee strict user/assistant alternation
  const messages: any[] = [];
  for (const m of rawMessages) {
    const prev = messages[messages.length - 1];
    if (prev && prev.role === m.role) {
      prev.content = [...prev.content, ...m.content];
    } else {
      messages.push(m);
    }
  }

  const baseUrl = (provider.baseUrl || 'https://api.anthropic.com/v1').replace(
    /\/+$/,
    ''
  );
  const url = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/messages`;

  // Cloud API (Anthropic): runs with native API defaults + ephemeral Prompt Caching
  // (up to 4 breakpoints: system + last tool + up to 2 non-thinking message blocks -> ~90% input discount)
  const resolvedMaxTokens = model.maxOutputTokens || 64000;

  const cloneMessagesWithCache = (enableCache: boolean) => {
    const cloned = messages.map((m) => ({
      role: m.role,
      content: Array.isArray(m.content)
        ? m.content.map((b: any) => ({ ...b }))
        : m.content,
    }));
    if (!enableCache || cloned.length === 0) return cloned;

    const markLastCacheableBlock = (msgObj: any) => {
      if (!Array.isArray(msgObj.content)) return;
      for (let idx = msgObj.content.length - 1; idx >= 0; idx--) {
        const blk = msgObj.content[idx];
        if (
          blk &&
          blk.type !== 'thinking' &&
          blk.type !== 'redacted_thinking'
        ) {
          blk.cache_control = { type: 'ephemeral' };
          return;
        }
      }
    };

    if (cloned.length >= 3) {
      markLastCacheableBlock(cloned[cloned.length - 3]);
      markLastCacheableBlock(cloned[cloned.length - 1]);
    } else {
      markLastCacheableBlock(cloned[cloned.length - 1]);
    }
    return cloned;
  };

  const buildBody = (maxTok: number, enableCache = true) => {
    const body: any = {
      model: model.id,
      max_tokens: maxTok,
      messages: cloneMessagesWithCache(enableCache),
      stream: true,
    };
    if (systemPrompt.trim()) {
      body.system = enableCache
        ? [
            {
              type: 'text',
              text: systemPrompt,
              cache_control: { type: 'ephemeral' },
            },
          ]
        : systemPrompt;
    }
    const maxAllowedThink = Math.min(maxTok - 1024, Math.floor(maxTok * 0.6));
    if (thinkingEnabledForRequest && maxAllowedThink >= 1024) {
      const budget = Math.min(thinkBudget, maxAllowedThink);
      body.thinking = { type: 'enabled', budget_tokens: budget };
    }
    if (tools.length > 0) {
      body.tools = tools.map((t, idx) => {
        const def: any = {
          name: t.qualifiedName,
          description: t.description || t.name,
          input_schema: t.inputSchema || { type: 'object', properties: {} },
        };
        if (enableCache && idx === tools.length - 1) {
          def.cache_control = { type: 'ephemeral' };
        }
        return def;
      });
    }
    return body;
  };

  const anthHeaders = {
    'Content-Type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': '2023-06-01',
  };

  let activeMaxTokens = resolvedMaxTokens;
  let activeCache = true;

  let res = await fetch(url, {
    method: 'POST',
    headers: anthHeaders,
    body: JSON.stringify(buildBody(activeMaxTokens, activeCache)),
    signal,
  });

  // Graceful fallbacks if a proxy rejects cache_control or an older Claude model caps max_tokens lower
  if (res.status === 400) {
    const errText = await res.text();
    let shouldRetry = false;
    if (/cache_control/i.test(errText) && activeCache) {
      activeCache = false;
      shouldRetry = true;
    }
    if (/max_tokens/i.test(errText) && activeMaxTokens > 8192) {
      activeMaxTokens = 8192;
      shouldRetry = true;
    }
    if (shouldRetry) {
      res = await fetch(url, {
        method: 'POST',
        headers: anthHeaders,
        body: JSON.stringify(buildBody(activeMaxTokens, activeCache)),
        signal,
      });
      if (res.status === 400 && activeMaxTokens > 8192) {
        const errText2 = await res.text();
        if (/max_tokens/i.test(errText2)) {
          activeMaxTokens = 8192;
          res = await fetch(url, {
            method: 'POST',
            headers: anthHeaders,
            body: JSON.stringify(buildBody(activeMaxTokens, activeCache)),
            signal,
          });
        } else {
          throw new Error(`Anthropic HTTP 400: ${errText2.slice(0, 600)}`);
        }
      }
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
  let stopReason: string | undefined;
  let inputTokens = 0;
  let outputTokens = 0;
  const toolBlocks = new Map<
    number,
    { id: string; name: string; argsRaw: string }
  >();
  const thinkingBlocksAcc = new Map<number, AnthropicThinkingBlock>();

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
    } else if (ev.type === 'message_delta') {
      if (ev.usage) {
        outputTokens = ev.usage.output_tokens || outputTokens;
      }
      if (typeof ev.delta?.stop_reason === 'string') {
        stopReason = ev.delta.stop_reason;
      }
    } else if (ev.type === 'content_block_start' && ev.content_block) {
      if (ev.content_block.type === 'tool_use') {
        toolBlocks.set(ev.index, {
          id: ev.content_block.id,
          name: ev.content_block.name,
          argsRaw: '',
        });
      } else if (ev.content_block.type === 'thinking') {
        thinkingBlocksAcc.set(ev.index, {
          type: 'thinking',
          thinking: String(ev.content_block.thinking || ''),
          signature: String(ev.content_block.signature || ''),
        });
      } else if (ev.content_block.type === 'redacted_thinking') {
        thinkingBlocksAcc.set(ev.index, {
          type: 'redacted_thinking',
          data: String(ev.content_block.data || ''),
        });
      }
    } else if (ev.type === 'content_block_delta' && ev.delta) {
      if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
        const now = Date.now();
        if (ttftMs === undefined) ttftMs = now - startTime;
        if (thinkingStart === undefined) thinkingStart = now;
        thinkingEnd = now;
        thinking += ev.delta.thinking;
        const tb = thinkingBlocksAcc.get(ev.index);
        if (tb && tb.type === 'thinking') {
          tb.thinking += ev.delta.thinking;
        }
        callbacks.onThinkingDelta(ev.delta.thinking);
      } else if (
        ev.delta.type === 'signature_delta' &&
        typeof ev.delta.signature === 'string'
      ) {
        const tb = thinkingBlocksAcc.get(ev.index);
        if (tb && tb.type === 'thinking') {
          tb.signature += ev.delta.signature;
        }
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

  const truncatedByMaxTokens = stopReason === 'max_tokens';
  const toolCalls: LlmToolCall[] = Array.from(toolBlocks.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, blk]) => {
      const { args, parseError } = parseToolArgsObject(
        blk.argsRaw,
        truncatedByMaxTokens
      );
      return {
        id: blk.id,
        name: blk.name,
        args,
        parseError,
      };
    });

  const anthropicThinkingBlocks: AnthropicThinkingBlock[] = Array.from(
    thinkingBlocksAcc.entries()
  )
    .sort((a, b) => a[0] - b[0])
    .map(([, b]) => b)
    .filter(
      (b) =>
        (b.type === 'thinking' && Boolean(b.signature)) ||
        (b.type === 'redacted_thinking' && Boolean(b.data))
    );

  let estimatedUsage = false;
  if (inputTokens === 0 && outputTokens === 0) {
    estimatedUsage = true;
    inputTokens = estimateTokens(
      systemPrompt +
        JSON.stringify(messages) +
        (tools.length ? JSON.stringify(tools.map((t) => t.inputSchema)) : '')
    );
    outputTokens = estimateTokens(
      text + thinking + JSON.stringify(toolCalls)
    );
  } else if (outputTokens === 0 && (text || thinking || toolCalls.length > 0)) {
    estimatedUsage = true;
    outputTokens = estimateTokens(
      text + thinking + JSON.stringify(toolCalls)
    );
  }

  return {
    text,
    thinking,
    anthropicThinkingBlocks:
      anthropicThinkingBlocks.length > 0 ? anthropicThinkingBlocks : undefined,
    stopReason,
    toolCalls,
    inputTokens,
    outputTokens,
    estimatedUsage,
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
  if (!schema || typeof schema !== 'object') return { type: 'STRING' };
  if (Array.isArray(schema)) return schema.map(sanitizeSchemaForGemini);

  // Handle Pydantic v2 / FastMCP Optional[T] unions: { anyOf: [{ type: 'string' }, { type: 'null' }] }
  const unionList = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (unionList && unionList.length > 0) {
    const hasNull = unionList.some(
      (item: any) => item && item.type === 'null'
    );
    const nonNullBranch =
      unionList.find((item: any) => item && item.type !== 'null') ||
      unionList[0];
    const sanitized = sanitizeSchemaForGemini(nonNullBranch);
    if (typeof schema.description === 'string' && !sanitized.description) {
      sanitized.description = schema.description;
    }
    if (hasNull) {
      sanitized.nullable = true;
    }
    return sanitized;
  }

  const out: any = {};
  if (typeof schema.description === 'string' && schema.description) {
    out.description = schema.description;
  }
  if (typeof schema.nullable === 'boolean') {
    out.nullable = schema.nullable;
  }

  if (schema.type !== undefined) {
    if (Array.isArray(schema.type)) {
      if (schema.type.includes('null')) out.nullable = true;
      const primary =
        schema.type.find((x: string) => x !== 'null') || 'string';
      out.type = String(primary).toUpperCase();
    } else if (schema.type === 'null') {
      out.type = 'STRING';
      out.nullable = true;
    } else {
      out.type = String(schema.type).toUpperCase();
    }
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const filteredEnum = schema.enum.filter((v: any) => v !== null);
    if (filteredEnum.length > 0) {
      out.enum = filteredEnum.map((v: any) => String(v));
      if (!out.type) out.type = 'STRING';
    }
  }

  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, any> = {};
    for (const [pk, pv] of Object.entries(schema.properties)) {
      props[pk] = sanitizeSchemaForGemini(pv);
    }
    if (Object.keys(props).length > 0) {
      out.properties = props;
      if (!out.type) out.type = 'OBJECT';
      if (Array.isArray(schema.required)) {
        const validReq = schema.required.filter(
          (k: any) => typeof k === 'string' && k in props
        );
        if (validReq.length > 0) {
          out.required = validReq;
        }
      }
    }
  }

  if (schema.items !== undefined) {
    out.items = sanitizeSchemaForGemini(schema.items);
    if (!out.type) out.type = 'ARRAY';
  }

  if (!out.type) {
    out.type = schema.properties ? 'OBJECT' : 'STRING';
  }
  if (out.type === 'ARRAY' && !out.items) {
    out.items = { type: 'STRING' };
  }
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

  const rawContents: any[] = [];
  for (const t of turns) {
    if (t.role === 'user') {
      const parts: any[] = [];
      if (t.content) parts.push({ text: t.content });
      if (t.images && t.images.length > 0 && model.supportsVision) {
        for (const img of t.images) {
          const { mimeType, base64 } = parseBase64DataUrl(img.dataUrl);
          parts.push({ inlineData: { mimeType, data: base64 } });
        }
      }
      if (parts.length > 0) {
        rawContents.push({ role: 'user', parts });
      }
    } else if (t.role === 'assistant') {
      const parts: any[] = [];
      if (t.content) parts.push({ text: t.content });
      if (t.toolCalls) {
        for (const tc of t.toolCalls) {
          const fcPart: any = {
            functionCall: { name: tc.name, args: tc.args || {} },
          };
          if (tc.thoughtSignature) {
            fcPart.thoughtSignature = tc.thoughtSignature;
          }
          parts.push(fcPart);
        }
      }
      if (parts.length > 0) rawContents.push({ role: 'model', parts });
    } else if (t.role === 'tool') {
      const parts: any[] = [
        {
          functionResponse: {
            name: t.toolName || 'tool',
            response: { output: t.content || '' },
          },
        },
      ];
      if (t.images && t.images.length > 0 && model.supportsVision) {
        for (const img of t.images.slice(0, 3)) {
          const { mimeType, base64 } = parseBase64DataUrl(img.dataUrl);
          parts.push({ inlineData: { mimeType, data: base64 } });
        }
      }
      // Group consecutive tool responses into a single Gemini user turn
      const prev = rawContents[rawContents.length - 1];
      if (
        prev &&
        prev.role === 'user' &&
        Array.isArray(prev.parts) &&
        prev.parts.some((p: any) => Boolean(p.functionResponse))
      ) {
        prev.parts.push(...parts);
      } else {
        rawContents.push({ role: 'user', parts });
      }
    }
  }

  // Defensive merge of adjacent identical roles to preserve strict user/model alternation
  const contents: any[] = [];
  for (const item of rawContents) {
    const prev = contents[contents.length - 1];
    if (prev && prev.role === item.role) {
      prev.parts = [...prev.parts, ...item.parts];
    } else {
      contents.push(item);
    }
  }

  const baseUrl = (
    provider.baseUrl || 'https://generativelanguage.googleapis.com/v1beta'
  ).replace(/\/+$/, '');
  const cleanModelId = model.id.replace(/^models\//, '');
  const url = `${baseUrl}/models/${encodeURIComponent(cleanModelId)}:streamGenerateContent?alt=sse`;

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
        functionDeclarations: tools.map((t) => {
          const cleanParams = sanitizeSchemaForGemini(t.inputSchema);
          const hasProps =
            cleanParams.properties &&
            Object.keys(cleanParams.properties).length > 0;
          const decl: any = {
            name: t.qualifiedName,
            description: t.description || t.name,
          };
          if (cleanParams.type !== 'OBJECT' || hasProps) {
            decl.parameters = cleanParams;
          }
          return decl;
        }),
      },
    ];
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 600)}`);
  }

  let text = '';
  let thinking = '';
  let stopReason: string | undefined;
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

    const cand = payload.candidates?.[0];
    if (typeof cand?.finishReason === 'string' && cand.finishReason) {
      stopReason = cand.finishReason;
    } else if (
      typeof payload.promptFeedback?.blockReason === 'string' &&
      payload.promptFeedback.blockReason
    ) {
      stopReason = payload.promptFeedback.blockReason;
    }

    const parts = cand?.content?.parts;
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
        const sig = part.thoughtSignature ?? part.thought_signature;
        toolCalls.push({
          id: `gem_${Date.now()}_${toolCalls.length}`,
          name: String(part.functionCall.name),
          args:
            part.functionCall.args && typeof part.functionCall.args === 'object'
              ? part.functionCall.args
              : {},
          thoughtSignature: typeof sig === 'string' ? sig : undefined,
        });
      }
    }
  });

  let estimatedUsage = false;
  if (inputTokens === 0 && outputTokens === 0) {
    estimatedUsage = true;
    inputTokens = estimateTokens(
      systemPrompt +
        JSON.stringify(contents) +
        (tools.length ? JSON.stringify(tools.map((t) => t.inputSchema)) : '')
    );
    outputTokens = estimateTokens(
      text + thinking + JSON.stringify(toolCalls)
    );
  } else if (outputTokens === 0 && (text || thinking || toolCalls.length > 0)) {
    estimatedUsage = true;
    outputTokens = estimateTokens(
      text + thinking + JSON.stringify(toolCalls)
    );
  }

  return {
    text,
    thinking,
    stopReason,
    toolCalls,
    inputTokens,
    outputTokens,
    estimatedUsage,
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

export function inferModelCapabilities(
  fullId: string,
  meta?: any
): { supportsVision: boolean; supportsThinking: boolean } {
  let supportsVision: boolean;
  const inputMods = meta?.architecture?.input_modalities;
  if (Array.isArray(inputMods)) {
    supportsVision = inputMods.includes('image');
  } else if (typeof meta?.architecture?.modality === 'string') {
    supportsVision = meta.architecture.modality.includes('image');
  } else if (/o1-mini|o3-mini/i.test(fullId)) {
    supportsVision = false;
  } else {
    supportsVision =
      /vision|-vl\b|qvq|pixtral|claude|gemini|gpt-4o|gpt-4\.1|gpt-5|gpt-6|\bo1\b|\bo3\b|o4|qwen3\.5|qwen4/i.test(
        fullId
      );
  }

  let supportsThinking: boolean;
  const supportedParams = meta?.supported_parameters;
  const thinkingIdPattern =
    /qwen3|qwen4|qwq|qvq|deepseek-r1|deepseek-reasoner|reasoner|think|claude-3-7|claude-4|claude-5|claude-opus|claude-sonnet|claude-haiku-[45]|claude-fable|claude-mythos|gemini-2\.5|gemini-3|gemini-4|gemini-helium|\bo1\b|o1-mini|\bo3\b|o3-mini|o4|gpt-5|gpt-6/i;
  if (Array.isArray(supportedParams)) {
    supportsThinking =
      supportedParams.includes('reasoning') ||
      supportedParams.includes('include_reasoning') ||
      thinkingIdPattern.test(fullId);
  } else {
    supportsThinking = thinkingIdPattern.test(fullId);
  }

  return { supportsVision, supportsThinking };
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
  const caps = inferModelCapabilities(fullId, m);
  return makeModel(providerId, id, cleanName, {
    contextWindow: Number(m.context_length) || 131072,
    maxOutputTokens: Number(m.top_provider?.max_completion_tokens) || undefined,
    supportsVision: caps.supportsVision,
    supportsThinking: caps.supportsThinking,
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
    .replace(/\/chat\/completions$/, '')
    .replace(/\/messages$/, '');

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
            .map((m) => {
              const id = String(m.id);
              const caps = inferModelCapabilities(id, m);
              return makeModel(
                'anthropic',
                id,
                String(m.display_name || id),
                {
                  contextWindow: 1000000,
                  maxOutputTokens: 64000,
                  supportsVision: caps.supportsVision,
                  supportsThinking: caps.supportsThinking,
                  inputPricePerMillion: /opus/i.test(id)
                    ? 15
                    : /haiku/i.test(id)
                      ? 0.8
                      : 3,
                  outputPricePerMillion: /opus/i.test(id)
                    ? 75
                    : /haiku/i.test(id)
                      ? 4
                      : 15,
                }
              );
            });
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
      const res = await fetch(`${baseUrl}/models?pageSize=100`, {
        headers: { 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(10_000),
      });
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
            const caps = inferModelCapabilities(id, m);
            return makeModel('google', id, String(m.displayName || id), {
              contextWindow: Number(m.inputTokenLimit) || 1048576,
              maxOutputTokens: Number(m.outputTokenLimit) || undefined,
              supportsVision: caps.supportsVision,
              supportsThinking: Boolean(m.thinking) || caps.supportsThinking,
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

  // For local servers (Strata / llama.cpp / llama-server), probe GET /props to discover
  // the real loaded KV context size (n_ctx) and active mmproj multimodal support (modalities.vision).
  let localPropsCtx = 0;
  let localPropsVision: boolean | undefined;
  if (provider.id === 'local') {
    const serverOrigin = baseUrl.replace(/\/v1$/i, '');
    try {
      const propsRes = await fetch(`${serverOrigin}/props`, {
        headers,
        signal: AbortSignal.timeout(2_500),
      });
      if (propsRes.ok) {
        const propsJson: any = await propsRes.json();
        localPropsCtx =
          Number(
            propsJson?.default_generation_settings?.n_ctx || propsJson?.n_ctx
          ) || 0;
        if (typeof propsJson?.modalities?.vision === 'boolean') {
          localPropsVision = propsJson.modalities.vision;
        }
      }
    } catch {
      // Non-llama.cpp local servers (LM Studio, Ollama, vLLM) simply may not expose /props
    }
  }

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
      const caps =
        provider.id === 'local'
          ? {
              supportsVision:
                m.capabilities?.vision !== undefined
                  ? Boolean(m.capabilities.vision)
                  : m.modalities?.vision !== undefined
                    ? Boolean(m.modalities.vision)
                    : localPropsVision !== undefined
                      ? localPropsVision
                      : true,
              supportsThinking: true,
            }
          : inferModelCapabilities(id, m);
      const detectedCtx =
        Number(m.max_context_length || m.context_length) ||
        (provider.id === 'local' ? localPropsCtx : 0) ||
        Number(m.meta?.n_ctx_train) ||
        131072;
      return makeModel(provider.id, id, id, {
        contextWindow: detectedCtx,
        supportsVision: caps.supportsVision,
        supportsThinking: caps.supportsThinking,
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

  const processLine = (rawLine: string) => {
    const line = rawLine.replace(/\r$/, '');
    if (line.startsWith('data:')) {
      const data = line.slice(5).trim();
      if (data) onEventData(data);
    }
  };

  try {
    while (true) {
      if (signal.aborted) {
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        break;
      }
      const { value, done } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });

      let nlIdx: number;
      while ((nlIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nlIdx);
        buffer = buffer.slice(nlIdx + 1);
        processLine(line);
      }
    }

    if (!signal.aborted && buffer.trim()) {
      for (const tailLine of buffer.split('\n')) {
        processLine(tailLine);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
