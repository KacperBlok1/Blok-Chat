import { ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { estimateTokens } from './defaults';
import { killProcessTree, spawnCrossPlatform } from './processUtils';
import {
  ImageAttachment,
  McpServerConfig,
  McpServerState,
  McpToolInfo,
} from './types';

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const MAX_STDIO_LINE_BUFFER_CHARS = 32 * 1024 * 1024;
const MAX_TOOLS_LIST_PAGES = 20;

class StdioMcpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private buffer = '';
  private stderrLog = '';
  private intentionalDisconnect = false;
  private pending = new Map<number, PendingRequest>();

  constructor(
    private readonly config: McpServerConfig,
    private readonly onUnexpectedExit?: (errorMessage: string) => void
  ) {}

  isAlive(): boolean {
    return Boolean(
      this.proc &&
        this.proc.exitCode === null &&
        this.proc.signalCode === null &&
        this.proc.stdin.writable
    );
  }

  async connect(): Promise<McpToolInfo[]> {
    this.intentionalDisconnect = false;
    const cmd = this.config.command;
    const args = this.config.args || [];

    this.proc = spawnCrossPlatform(cmd, args, {
      cwd: this.config.cwd || undefined,
      env: { ...process.env, ...(this.config.env || {}) },
      windowsHide: true,
    });

    this.proc.stdin.on('error', () => {
      // Prevent unhandled EPIPE if child process exits before stdin write finishes
    });

    this.proc.stdout.setEncoding('utf8');
    this.proc.stderr.setEncoding('utf8');

    this.proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    this.proc.stderr.on('data', (chunk: string) => {
      this.stderrLog = (this.stderrLog + chunk).slice(-3000);
    });

    this.proc.on('error', (err) => {
      this.rejectAll(new Error(`Błąd uruchamiania MCP (${cmd}): ${err.message}`));
    });

    this.proc.on('exit', (code, signal) => {
      const detail = this.stderrLog.trim()
        ? `\n${this.stderrLog.trim().slice(-600)}`
        : '';
      const errMsg = `Serwer MCP "${this.config.id}" zakończył działanie (code=${code}, signal=${signal}).${detail}`;
      this.rejectAll(new Error(errMsg));
      this.proc = null;
      if (!this.intentionalDisconnect) {
        this.onUnexpectedExit?.(errMsg);
      }
    });

    const initTimeoutMs = Math.max((this.config.timeoutSeconds || 120) * 1000, 90_000);

    await this.request(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'blok-chat', version: '1.7.0' },
      },
      initTimeoutMs
    );

    this.notify('notifications/initialized', {});

    const rawTools: any[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page++) {
      const params: Record<string, unknown> = cursor ? { cursor } : {};
      const toolsResp = await this.request('tools/list', params, 30_000);
      if (Array.isArray(toolsResp?.tools)) {
        rawTools.push(...toolsResp.tools);
      }
      if (
        typeof toolsResp?.nextCursor === 'string' &&
        toolsResp.nextCursor &&
        toolsResp.nextCursor !== cursor
      ) {
        cursor = toolsResp.nextCursor;
      } else {
        break;
      }
    }

    return rawTools.map((t: any): McpToolInfo => {
      const inputSchema =
        t.inputSchema && typeof t.inputSchema === 'object'
          ? t.inputSchema
          : { type: 'object', properties: {} };
      const desc = String(t.description || '');
      const schemaStr = JSON.stringify({
        name: t.name,
        description: desc,
        parameters: inputSchema,
      });
      return {
        serverId: this.config.id,
        name: String(t.name),
        description: desc,
        inputSchema,
        estimatedTokens: estimateTokens(schemaStr),
      };
    });
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ text: string; images: ImageAttachment[]; isError: boolean }> {
    const callStartedAt = Date.now();
    const timeoutMs = (this.config.timeoutSeconds || 120) * 1000;
    const result = await this.request(
      'tools/call',
      { name: toolName, arguments: args || {} },
      timeoutMs,
      signal
    );

    const isError = Boolean(result?.isError);
    const content = Array.isArray(result?.content) ? result.content : [];
    const textParts: string[] = [];
    const images: ImageAttachment[] = [];

    for (const item of content) {
      if (item?.type === 'text' && typeof item.text === 'string') {
        textParts.push(item.text);
      } else if (item?.type === 'image' && typeof item.data === 'string') {
        const mimeType = String(item.mimeType || 'image/png');
        const dataUrl = item.data.startsWith('data:')
          ? item.data
          : `data:${mimeType};base64,${item.data}`;
        images.push({
          id: `mcp-img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: `${toolName}.${mimeType.split('/')[1] || 'png'}`,
          mimeType,
          dataUrl,
        });
      } else if (item?.type === 'resource' && item.resource?.text) {
        textParts.push(String(item.resource.text));
      }
    }

    const combinedText = textParts.join('\n').trim();

    // Only extract rendered local image file paths when the tool call succeeded
    if (!isError) {
      const foundPaths = new Set<string>(extractLocalImagePaths(combinedText));
      // Also check explicit output file path args (e.g. output_path in render_viewport_to_path),
      // provided the file was actually written/updated during this call.
      if (args && typeof args === 'object') {
        for (const [k, v] of Object.entries(args)) {
          if (
            typeof v === 'string' &&
            /(?:output_path|file_?path|save_?path|image_?path|^path$)/i.test(k)
          ) {
            for (const p of extractLocalImagePaths(v)) {
              try {
                const st = fs.statSync(p);
                if (st.mtimeMs >= callStartedAt - 2000) {
                  foundPaths.add(p);
                }
              } catch {
                // ignore
              }
            }
          }
        }
      }
      for (const imgPath of foundPaths) {
        if (images.some((i) => i.sourcePath === imgPath)) continue;
        const loaded = loadLocalImageAsAttachment(imgPath);
        if (loaded) images.push(loaded);
      }
    }

    return {
      text:
        combinedText ||
        (images.length > 0
          ? `[Zwrócono ${images.length} obraz(y) z narzędzia ${toolName}]`
          : JSON.stringify(result)),
      images,
      isError,
    };
  }

  disconnect(sync = false): void {
    this.intentionalDisconnect = true;
    this.rejectAll(new Error('Serwer MCP rozłączony.'));
    if (this.proc) {
      const proc = this.proc;
      this.proc = null;
      killProcessTree(proc, { sync });
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) return;
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n';
    this.proc.stdin.write(msg, 'utf8');
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin.writable) {
        reject(new Error(`Serwer MCP "${this.config.id}" nie jest uruchomiony.`));
        return;
      }

      const id = this.nextId++;
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          reject(new Error('Wywołanie narzędzia MCP przerwane przez użytkownika.'));
        }
      };

      if (signal) {
        if (signal.aborted) {
          reject(new Error('Wywołanie narzędzia MCP przerwane przez użytkownika.'));
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', onAbort);
        const tail = this.stderrLog.trim()
          ? `\nLogi serwera: ${this.stderrLog.trim().slice(-400)}`
          : '';
        reject(
          new Error(
            `Przekroczono czas oczekiwania (${Math.round(timeoutMs / 1000)}s) na "${method}" w serwerze "${this.config.id}".${tail}`
          )
        );
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });

      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      this.proc.stdin.write(payload, 'utf8');
    });
  }

  private sendRawJsonRpc(payloadObj: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin.writable) return;
    try {
      this.proc.stdin.write(JSON.stringify(payloadObj) + '\n', 'utf8');
    } catch {
      // ignore EPIPE
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    if (
      this.buffer.length > MAX_STDIO_LINE_BUFFER_CHARS &&
      this.buffer.indexOf('\n') === -1
    ) {
      this.buffer = '';
      this.rejectAll(
        new Error(
          `Serwer MCP "${this.config.id}" przekroczył limit bufora stdout (32 MB bez znaku nowej linii).`
        )
      );
      return;
    }

    let newlineIdx: number;
    while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        // Ignore non-JSON log lines printed to stdout
        continue;
      }

      // 1. Response to a client request
      if (typeof msg.id === 'number' && !msg.method && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(
            new Error(msg.error.message || JSON.stringify(msg.error))
          );
        } else {
          entry.resolve(msg.result);
        }
        continue;
      }

      // 2. Incoming JSON-RPC request from the MCP server (e.g. ping, roots/list)
      if (
        (typeof msg.id === 'number' || typeof msg.id === 'string') &&
        typeof msg.method === 'string'
      ) {
        if (msg.method === 'ping') {
          this.sendRawJsonRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'roots/list') {
          this.sendRawJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            result: { roots: [] },
          });
        } else {
          this.sendRawJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32601,
              message: `Method not supported by Blok-Chat client: ${msg.method}`,
            },
          });
        }
      }
    }
  }

  private rejectAll(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }
}

export function extractLocalImagePaths(text: string): string[] {
  if (!text) return [];
  const results = new Set<string>();
  // Match Windows absolute paths (C:\...\file.png or C:/.../file.png)
  const winRegex = /([A-Za-z]:[\\/][^"'\r\n<>|*?\t]+?\.(?:png|jpg|jpeg|webp))/gi;
  let m: RegExpExecArray | null;
  while ((m = winRegex.exec(text)) !== null) {
    const cleaned = m[1].replace(/\\\\/g, '\\').trim();
    try {
      if (fs.existsSync(cleaned) && fs.statSync(cleaned).isFile()) {
        results.add(cleaned);
      }
    } catch {
      // ignore
    }
  }

  // Only match POSIX `/...` paths on non-Windows platforms so relative URLs like `/img/a.png`
  // never accidentally resolve against the current Windows drive root (`C:\img\a.png`).
  if (process.platform !== 'win32') {
    const posixRegex =
      /(?:^|[\s"'=(])(\/[^"'\r\n<>|*?\t]+?\.(?:png|jpg|jpeg|webp))/gi;
    while ((m = posixRegex.exec(text)) !== null) {
      const cleaned = m[1].trim();
      try {
        if (fs.existsSync(cleaned) && fs.statSync(cleaned).isFile()) {
          results.add(cleaned);
        }
      } catch {
        // ignore
      }
    }
  }
  return Array.from(results);
}

export function loadLocalImageAsAttachment(
  filePath: string
): ImageAttachment | null {
  try {
    const stat = fs.statSync(filePath);
    // Limit to 15MB so we don't blow up webview memory
    if (!stat.isFile() || stat.size === 0 || stat.size > 15 * 1024 * 1024) {
      return null;
    }
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
    };
    const mimeType = mimeMap[ext] || 'image/png';
    const b64 = fs.readFileSync(filePath).toString('base64');
    return {
      id: `file-img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: path.basename(filePath),
      mimeType,
      dataUrl: `data:${mimeType};base64,${b64}`,
      sourcePath: filePath,
    };
  } catch {
    return null;
  }
}

export interface QualifiedMcpTool extends McpToolInfo {
  qualifiedName: string;
}

function mcpRuntimeSignature(cfg: McpServerConfig): string {
  return JSON.stringify({
    command: cfg.command,
    args: cfg.args || [],
    cwd: cfg.cwd || '',
    env: cfg.env || {},
    timeoutSeconds: cfg.timeoutSeconds || 120,
  });
}

export function sanitizeMcpServerPrefix(serverId: string): string {
  let clean = serverId
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!clean || /^ws$/i.test(clean)) {
    clean = `mcp_${clean || 'srv'}`;
  }
  return clean;
}

export class McpManager {
  private clients = new Map<string, StdioMcpClient>();
  private states = new Map<string, McpServerState>();
  private runtimeSigs = new Map<string, string>();
  private configs: McpServerConfig[] = [];
  private onChangeCallback?: () => void;

  setOnChange(cb: () => void): void {
    this.onChangeCallback = cb;
  }

  private emitChange(): void {
    this.onChangeCallback?.();
  }

  isClientConnected(id: string): boolean {
    const client = this.clients.get(id);
    const st = this.states.get(id);
    return Boolean(client && client.isAlive() && st?.status === 'connected');
  }

  syncConfigs(configs: McpServerConfig[]): void {
    const prevIds = new Set(this.configs.map((c) => c.id));
    this.configs = configs.map((c) => ({ ...c }));

    // Disconnect removed or disabled servers
    for (const id of prevIds) {
      const next = this.configs.find((c) => c.id === id);
      if (!next || !next.enabled) {
        this.disconnectServer(id);
      }
    }

    // Ensure state entries exist & auto-connect newly enabled or reconfigured servers
    for (const cfg of this.configs) {
      if (!this.states.has(cfg.id)) {
        this.states.set(cfg.id, {
          id: cfg.id,
          status: 'disconnected',
          tools: [],
        });
      }
      if (cfg.enabled) {
        const st = this.states.get(cfg.id);
        const nextSig = mcpRuntimeSignature(cfg);
        const prevSig = this.runtimeSigs.get(cfg.id);
        const configChanged = prevSig !== undefined && prevSig !== nextSig;
        if (
          configChanged ||
          (!this.clients.has(cfg.id) && st?.status !== 'connecting')
        ) {
          void this.connectServer(cfg);
        }
      }
    }

    // Remove state entries for deleted servers
    for (const id of Array.from(this.states.keys())) {
      if (!this.configs.some((c) => c.id === id)) {
        this.states.delete(id);
        this.runtimeSigs.delete(id);
      }
    }
    this.emitChange();
  }

  async connectServer(config: McpServerConfig): Promise<void> {
    const existingIdx = this.configs.findIndex((c) => c.id === config.id);
    if (existingIdx >= 0) {
      this.configs[existingIdx] = { ...config };
    } else {
      this.configs.push({ ...config });
    }
    this.disconnectServer(config.id, false);
    const sig = mcpRuntimeSignature(config);
    let clientRef: StdioMcpClient | null = null;
    const client = new StdioMcpClient(config, (unexpectedErr) => {
      if (this.clients.get(config.id) !== clientRef) return;
      this.clients.delete(config.id);
      const prevTools = this.states.get(config.id)?.tools || [];
      this.states.set(config.id, {
        id: config.id,
        status: 'error',
        error: unexpectedErr,
        tools: prevTools,
      });
      this.emitChange();
    });
    clientRef = client;
    this.clients.set(config.id, client);
    this.runtimeSigs.set(config.id, sig);
    this.states.set(config.id, {
      id: config.id,
      status: 'connecting',
      tools: [],
    });
    this.emitChange();

    try {
      const tools = await client.connect();
      if (this.clients.get(config.id) !== client) {
        client.disconnect();
        return;
      }
      this.states.set(config.id, {
        id: config.id,
        status: 'connected',
        tools,
      });
    } catch (err: any) {
      client.disconnect();
      if (this.clients.get(config.id) !== client) {
        return;
      }
      this.clients.delete(config.id);
      this.states.set(config.id, {
        id: config.id,
        status: 'error',
        error: err?.message || String(err),
        tools: [],
      });
    }
    this.emitChange();
  }

  disconnectServer(id: string, emit = true, sync = false): void {
    const client = this.clients.get(id);
    if (client) {
      client.disconnect(sync);
      this.clients.delete(id);
    }
    const existing = this.states.get(id);
    if (existing) {
      this.states.set(id, {
        id,
        status: 'disconnected',
        tools: existing.tools,
      });
    }
    if (emit) this.emitChange();
  }

  getStates(): McpServerState[] {
    return this.configs.map(
      (cfg) =>
        this.states.get(cfg.id) || {
          id: cfg.id,
          status: 'disconnected',
          tools: [],
        }
    );
  }

  getActiveTools(): QualifiedMcpTool[] {
    const out: QualifiedMcpTool[] = [];
    for (const cfg of this.configs) {
      if (!cfg.enabled) continue;
      const st = this.states.get(cfg.id);
      if (!st || st.status !== 'connected') continue;
      for (const tool of st.tools) {
        if (
          Array.isArray(cfg.enabledTools) &&
          !cfg.enabledTools.includes(tool.name)
        ) {
          continue;
        }
        const safeServer = sanitizeMcpServerPrefix(cfg.id);
        const safeTool = tool.name
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .replace(/_{2,}/g, '_');
        out.push({
          ...tool,
          qualifiedName: `${safeServer}__${safeTool}`,
        });
      }
    }
    out.sort((a, b) => a.qualifiedName.localeCompare(b.qualifiedName));
    return out;
  }

  getActiveToolsTokenOverhead(): number {
    return this.getActiveTools().reduce((sum, t) => sum + t.estimatedTokens, 0);
  }

  async callQualifiedTool(
    qualifiedName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{
    serverId: string;
    toolName: string;
    text: string;
    images: ImageAttachment[];
    isError: boolean;
  }> {
    const active = this.getActiveTools();
    let match = active.find((t) => t.qualifiedName === qualifiedName);
    // Fallback: some local models strip the "server__" prefix
    if (!match) {
      match = active.find((t) => t.name === qualifiedName);
    }
    if (!match) {
      throw new Error(`Nieznane lub wyłączone narzędzie MCP: "${qualifiedName}"`);
    }
    const client = this.clients.get(match.serverId);
    if (!client) {
      throw new Error(`Serwer MCP "${match.serverId}" nie jest połączony.`);
    }
    const res = await client.callTool(match.name, args, signal);
    return {
      serverId: match.serverId,
      toolName: match.name,
      ...res,
    };
  }

  async callDirectTool(
    serverId: string,
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<{ text: string; images: ImageAttachment[]; isError: boolean }> {
    const client = this.clients.get(serverId);
    if (!client) {
      const cfg = this.configs.find((c) => c.id === serverId);
      if (!cfg) {
        throw new Error(`Brak skonfigurowanego serwera MCP "${serverId}".`);
      }
      await this.connectServer(cfg);
    }
    const activeClient = this.clients.get(serverId);
    if (!activeClient) {
      const st = this.states.get(serverId);
      throw new Error(
        st?.error || `Nie udało się połączyć z serwerem MCP "${serverId}".`
      );
    }
    return activeClient.callTool(toolName, args);
  }

  dispose(): void {
    for (const id of Array.from(this.clients.keys())) {
      this.disconnectServer(id, false, true);
    }
  }
}
