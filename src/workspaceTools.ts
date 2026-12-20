import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { estimateTokens } from './defaults';
import { QualifiedMcpTool } from './mcpManager';
import {
  ContextAttachment,
  FileCheckpointEntry,
  PendingApproval,
  PermissionMode,
} from './types';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'build',
  'out',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  'target',
]);

const READ_ONLY_WS_TOOLS = new Set([
  'ws__list_files',
  'ws__read_file',
  'ws__search_files',
]);

export function snapshotFileForCheckpoint(
  relOrAbs: string
): FileCheckpointEntry | null {
  try {
    const { absPath, relPath } = resolveWorkspacePath(relOrAbs);
    if (fs.existsSync(absPath)) {
      const st = fs.statSync(absPath);
      if (!st.isFile() || st.size > 2_000_000) return null;
      return {
        relPath: relPath.replace(/\\/g, '/'),
        absPath,
        existed: true,
        originalContent: fs.readFileSync(absPath, 'utf8'),
      };
    }
    return {
      relPath: relPath.replace(/\\/g, '/'),
      absPath,
      existed: false,
    };
  } catch {
    return null;
  }
}

export function revertCheckpointEntries(
  entries: FileCheckpointEntry[]
): string[] {
  const restored: string[] = [];
  for (const entry of entries) {
    // Re-verify path stays inside workspace before writing/deleting
    const { absPath } = resolveWorkspacePath(entry.absPath);
    if (entry.existed) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, entry.originalContent ?? '', 'utf8');
      restored.push(`Przywrócono: ${entry.relPath}`);
    } else if (fs.existsSync(absPath)) {
      fs.unlinkSync(absPath);
      restored.push(`Usunięto nowy plik: ${entry.relPath}`);
    }
  }
  return restored;
}

export function findWorkspaceFiles(query: string, limit = 18): string[] {
  const root = getWorkspaceRoot();
  if (!root) return [];
  const q = query.trim().toLowerCase();
  const matches: string[] = [];
  const MAX_SCAN = 1500;
  let scanned = 0;

  const walk = (dir: string) => {
    if (scanned >= MAX_SCAN || matches.length >= limit * 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (scanned >= MAX_SCAN || matches.length >= limit * 4) break;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) walk(path.join(dir, ent.name));
        continue;
      }
      scanned++;
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (!q || rel.toLowerCase().includes(q)) {
        matches.push(rel);
      }
    }
  };

  walk(root);
  // Prioritize basename matches over deep path matches
  matches.sort((a, b) => {
    const aBase = path.basename(a).toLowerCase();
    const bBase = path.basename(b).toLowerCase();
    const aStarts = q && aBase.startsWith(q) ? 0 : 1;
    const bStarts = q && bBase.startsWith(q) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return a.length - b.length;
  });
  return matches.slice(0, limit);
}

export function readWorkspaceFileAttachment(
  relPath: string
): ContextAttachment {
  const { absPath, relPath: cleanRel } = resolveWorkspacePath(relPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Plik nie istnieje: ${cleanRel}`);
  }
  const st = fs.statSync(absPath);
  if (!st.isFile() || st.size > 1_000_000) {
    throw new Error(`Nie można załączyć pliku (zbyt duży lub katalog): ${cleanRel}`);
  }
  const content = fs.readFileSync(absPath, 'utf8');
  const ext = path.extname(absPath).slice(1).toLowerCase();
  return {
    id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'file',
    label: cleanRel.replace(/\\/g, '/'),
    filePath: absPath,
    language: ext || undefined,
    content,
  };
}

export function loadProjectRulesFile(): {
  fileName: string;
  absPath: string;
  content: string;
} | null {
  const root = getWorkspaceRoot();
  if (!root) return null;
  const candidates = ['.blokrules', 'BLOK.md', 'CLAUDE.md'];
  for (const name of candidates) {
    const absPath = path.join(root, name);
    try {
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        const raw = fs.readFileSync(absPath, 'utf8').trim();
        if (!raw) continue;
        return {
          fileName: name,
          absPath,
          content: raw.slice(0, 12_000),
        };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export async function openWorkspaceFileInEditor(
  filePath: string,
  line?: number
): Promise<boolean> {
  try {
    let absPath = filePath;
    if (!path.isAbsolute(filePath)) {
      const root = getWorkspaceRoot();
      if (!root) return false;
      absPath = path.resolve(root, filePath);
    }
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      return false;
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
    const ed = await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.Beside,
      preview: false,
    });
    if (line && line > 0) {
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      ed.selection = new vscode.Selection(pos, pos);
      ed.revealRange(
        new vscode.Range(pos, pos),
        vscode.TextEditorRevealType.InCenter
      );
    }
    return true;
  } catch {
    return false;
  }
}

export function getWorkspaceRoot(): string | null {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? folder.uri.fsPath : null;
}

function resolveWorkspacePath(relOrAbs: string): {
  absPath: string;
  relPath: string;
  root: string;
} {
  const root = getWorkspaceRoot();
  if (!root) {
    throw new Error(
      'Brak otwartego folderu (workspace) w VS Code. Otwórz folder projektu, aby używać narzędzi plików i terminala.'
    );
  }
  const absPath = path.isAbsolute(relOrAbs)
    ? path.normalize(relOrAbs)
    : path.resolve(root, relOrAbs || '.');

  const normRoot = path.resolve(root);
  const rel = path.relative(normRoot, absPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Ścieżka "${relOrAbs}" wychodzi poza otwarty folder projektu (${normRoot}).`
    );
  }
  return { absPath, relPath: rel || '.', root: normRoot };
}

export function getWorkspaceTools(): QualifiedMcpTool[] {
  const rawDefs: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }> = [
    {
      name: 'list_files',
      description:
        'List files and directories inside the VS Code workspace (ignores node_modules, .git, dist, __pycache__).',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Relative subfolder path (default: workspace root ".")',
          },
          recursive: {
            type: 'boolean',
            description: 'List recursively up to 200 entries (default: true)',
          },
        },
      },
    },
    {
      name: 'read_file',
      description:
        'Read a text file in the workspace with 1-based line numbers.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file' },
          start_line: { type: 'integer', description: 'Optional 1-based start line' },
          end_line: { type: 'integer', description: 'Optional 1-based end line' },
        },
        required: ['path'],
      },
    },
    {
      name: 'search_files',
      description:
        'Search for a text or regex pattern across files in the workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search string or regex pattern' },
          path: { type: 'string', description: 'Optional subfolder to scope search' },
          is_regex: { type: 'boolean', description: 'Treat query as regex (default: false)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'write_file',
      description:
        'Create a new file or overwrite an existing file in the workspace (creates parent directories automatically).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to write' },
          content: { type: 'string', description: 'Full file content' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'edit_file',
      description:
        'Apply one or more exact search-and-replace edits to an existing workspace file.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to the file' },
          edits: {
            type: 'array',
            description: 'List of { target, replacement } exact string replacements',
            items: {
              type: 'object',
              properties: {
                target: { type: 'string', description: 'Exact existing text to replace' },
                replacement: { type: 'string', description: 'New replacement text' },
              },
              required: ['target', 'replacement'],
            },
          },
        },
        required: ['path', 'edits'],
      },
    },
    {
      name: 'delete_file',
      description: 'Delete a file inside the workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path to delete' },
        },
        required: ['path'],
      },
    },
    {
      name: 'run_command',
      description:
        'Run a shell command in the workspace terminal (PowerShell on Windows, sh on Linux/macOS) and return stdout, stderr, and exit code.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          cwd: {
            type: 'string',
            description: 'Optional relative working directory inside workspace',
          },
          timeout_seconds: {
            type: 'integer',
            description: 'Command timeout in seconds (default: 60, max: 300)',
          },
        },
        required: ['command'],
      },
    },
  ];

  return rawDefs.map((d) => {
    const qualifiedName = `ws__${d.name}`;
    return {
      serverId: 'workspace',
      name: d.name,
      qualifiedName,
      description: d.description,
      inputSchema: d.inputSchema,
      estimatedTokens: estimateTokens(
        JSON.stringify({
          name: qualifiedName,
          description: d.description,
          parameters: d.inputSchema,
        })
      ),
    };
  });
}

export function getWorkspaceToolsTokenOverhead(): number {
  return getWorkspaceTools().reduce((sum, t) => sum + t.estimatedTokens, 0);
}

export function isWorkspaceTool(qualifiedName: string): boolean {
  return qualifiedName.startsWith('ws__');
}

export function isToolReadOnly(qualifiedName: string): boolean {
  if (READ_ONLY_WS_TOOLS.has(qualifiedName)) return true;
  if (qualifiedName.startsWith('ws__')) return false;
  // For MCP tools, inspect short name after server__
  const short = qualifiedName.includes('__')
    ? qualifiedName.split('__').slice(1).join('__')
    : qualifiedName;
  return /^(get_|list_|search_|read_|describe_|inspect_|jump_to_|render_)/i.test(short);
}

export function requiresApproval(
  mode: PermissionMode,
  qualifiedName: string
): boolean {
  if (mode === 'bypass') return false;
  if (mode === 'ask_all') return true;
  // ask_important: auto-allow read-only tools, prompt on writes / commands / write MCP tools
  return !isToolReadOnly(qualifiedName);
}

export function buildPendingApproval(
  toolCallId: string,
  qualifiedName: string,
  args: Record<string, unknown>
): PendingApproval {
  const isWs = isWorkspaceTool(qualifiedName);
  const serverId = isWs
    ? 'workspace'
    : qualifiedName.includes('__')
      ? qualifiedName.split('__')[0]
      : 'mcp';
  const toolName = qualifiedName.includes('__')
    ? qualifiedName.split('__').slice(1).join('__')
    : qualifiedName;

  if (qualifiedName === 'ws__run_command') {
    const cmd = String(args.command || '');
    const cwd = args.cwd ? ` (cwd: ${args.cwd})` : '';
    return {
      id: `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolCallId,
      serverId,
      toolName,
      title: `💻 Uruchom komendę w terminalu${cwd}`,
      detail: cmd,
      risk: 'command',
      args,
    };
  }

  if (qualifiedName === 'ws__write_file') {
    const p = String(args.path || '');
    const content = String(args.content || '');
    const lines = content.split(/\r?\n/).length;
    return {
      id: `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolCallId,
      serverId,
      toolName,
      title: `📝 Zapisz plik: ${p} (${lines} linii)`,
      detail: content.slice(0, 1200) + (content.length > 1200 ? '\n...(skrócono podgląd)...' : ''),
      risk: 'write',
      args,
    };
  }

  if (qualifiedName === 'ws__edit_file') {
    const p = String(args.path || '');
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const preview = edits
      .slice(0, 4)
      .map(
        (e: any, i: number) =>
          `--- Zmiana #${i + 1} ---\n- ${String(e?.target || '').slice(0, 260)}\n+ ${String(e?.replacement || '').slice(0, 260)}`
      )
      .join('\n\n');
    return {
      id: `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolCallId,
      serverId,
      toolName,
      title: `✏️ Edytuj plik: ${p} (${edits.length} zmian)`,
      detail: preview || JSON.stringify(args, null, 2),
      risk: 'write',
      args,
    };
  }

  if (qualifiedName === 'ws__delete_file') {
    const p = String(args.path || '');
    return {
      id: `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolCallId,
      serverId,
      toolName,
      title: `🗑️ Usuń plik: ${p}`,
      detail: `Plik zostanie usunięty z dysku: ${p}`,
      risk: 'write',
      args,
    };
  }

  if (isWs) {
    return {
      id: `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      toolCallId,
      serverId,
      toolName,
      title: `📂 Odczyt projektu: ${toolName}`,
      detail: JSON.stringify(args, null, 2),
      risk: 'read',
      args,
    };
  }

  return {
    id: `appr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    toolCallId,
    serverId,
    toolName,
    title: `🔌 Narzędzie MCP: ${serverId}.${toolName}`,
    detail: JSON.stringify(args, null, 2).slice(0, 1400),
    risk: isToolReadOnly(qualifiedName) ? 'read' : 'mcp',
    args,
  };
}

export async function executeWorkspaceTool(
  qualifiedName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ text: string; isError: boolean }> {
  try {
    switch (qualifiedName) {
      case 'ws__list_files':
        return { text: doListFiles(args), isError: false };
      case 'ws__read_file':
        return { text: doReadFile(args), isError: false };
      case 'ws__search_files':
        return { text: doSearchFiles(args), isError: false };
      case 'ws__write_file':
        return { text: await doWriteFile(args), isError: false };
      case 'ws__edit_file':
        return { text: await doEditFile(args), isError: false };
      case 'ws__delete_file':
        return { text: doDeleteFile(args), isError: false };
      case 'ws__run_command':
        return await doRunCommand(args, signal);
      default:
        return {
          text: `Nieznane narzędzie workspace: ${qualifiedName}`,
          isError: true,
        };
    }
  } catch (err: any) {
    return {
      text: `Błąd ${qualifiedName}: ${err?.message || String(err)}`,
      isError: true,
    };
  }
}

function doListFiles(args: Record<string, unknown>): string {
  const { absPath, root } = resolveWorkspacePath(String(args.path || '.'));
  const recursive = args.recursive !== false;
  const results: string[] = [];
  const MAX = 200;

  const walk = (dir: string) => {
    if (results.length >= MAX) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= MAX) break;
      if (ent.isDirectory() && IGNORED_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      results.push(ent.isDirectory() ? `${rel}/` : rel);
      if (recursive && ent.isDirectory()) {
        walk(full);
      }
    }
  };

  walk(absPath);
  if (results.length === 0) return '(pusty katalog)';
  const suffix =
    results.length >= MAX ? `\n...(limit ${MAX} pozycji osiągnięty)` : '';
  return results.join('\n') + suffix;
}

function doReadFile(args: Record<string, unknown>): string {
  const { absPath, relPath } = resolveWorkspacePath(String(args.path || ''));
  if (!fs.existsSync(absPath)) {
    throw new Error(`Plik nie istnieje: ${relPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`To nie jest plik: ${relPath}`);
  }
  if (stat.size > 1_500_000) {
    throw new Error(
      `Plik ${relPath} jest za duży (${Math.round(stat.size / 1024)} KB). Użyj search_files lub podaj mniejszy plik.`
    );
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, Number(args.start_line) || 1);
  const end = Math.min(
    lines.length,
    Number(args.end_line) || Math.min(lines.length, start + 399)
  );
  const numbered = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}: ${line}`)
    .join('\n');
  const header = `Plik: ${relPath} (linie ${start}-${end} z ${lines.length})\n`;
  return header + numbered;
}

function doSearchFiles(args: Record<string, unknown>): string {
  const query = String(args.query || '');
  if (!query) throw new Error('Parametr query jest wymagany.');
  const { absPath, root } = resolveWorkspacePath(String(args.path || '.'));
  const isRegex = Boolean(args.is_regex);
  const matcher = isRegex ? new RegExp(query, 'i') : null;
  const queryLower = query.toLowerCase();

  const matches: string[] = [];
  const MAX_MATCHES = 80;

  const walk = (dir: string) => {
    if (matches.length >= MAX_MATCHES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (matches.length >= MAX_MATCHES) break;
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) walk(path.join(dir, ent.name));
        continue;
      }
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        if (st.size > 500_000) continue;
        const buf = fs.readFileSync(full);
        // Skip binary files containing null bytes
        if (buf.includes(0)) continue;
        const text = buf.toString('utf8');
        const lines = text.split(/\r?\n/);
        const rel = path.relative(root, full).replace(/\\/g, '/');
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          const hit = matcher
            ? matcher.test(line)
            : line.toLowerCase().includes(queryLower);
          if (hit) {
            matches.push(`${rel}:${i + 1}: ${line.trim().slice(0, 180)}`);
            if (matches.length >= MAX_MATCHES) break;
          }
        }
      } catch {
        // ignore unreadable file
      }
    }
  };

  if (fs.statSync(absPath).isFile()) {
    walk(path.dirname(absPath));
  } else {
    walk(absPath);
  }

  if (matches.length === 0) return `Brak dopasowań dla "${query}".`;
  return (
    matches.join('\n') +
    (matches.length >= MAX_MATCHES
      ? `\n...(pokazano pierwsze ${MAX_MATCHES} dopasowań)`
      : '')
  );
}

async function doWriteFile(args: Record<string, unknown>): Promise<string> {
  const { absPath, relPath } = resolveWorkspacePath(String(args.path || ''));
  const content = String(args.content ?? '');
  const existed = fs.existsSync(absPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content, 'utf8');
  const lineCount = content.split(/\r?\n/).length;
  return `${existed ? 'Nadpisano' : 'Utworzono'} plik ${relPath} (${lineCount} linii).`;
}

async function doEditFile(args: Record<string, unknown>): Promise<string> {
  const { absPath, relPath } = resolveWorkspacePath(String(args.path || ''));
  if (!fs.existsSync(absPath)) {
    throw new Error(`Plik nie istnieje: ${relPath}`);
  }
  const edits = Array.isArray(args.edits) ? args.edits : [];
  if (edits.length === 0) {
    throw new Error('Brak wpisów w tablicy edits.');
  }

  let content = fs.readFileSync(absPath, 'utf8');
  // Validate all targets exist before modifying
  for (let i = 0; i < edits.length; i++) {
    const target = String((edits[i] as any)?.target ?? '');
    if (!target) {
      throw new Error(`Edycja #${i + 1} ma puste pole target.`);
    }
    if (!content.includes(target)) {
      throw new Error(
        `Nie znaleziono dokładnego fragmentu target w ${relPath} (edycja #${i + 1}): "${target.slice(0, 120)}"`
      );
    }
  }

  let applied = 0;
  for (const edit of edits) {
    const target = String((edit as any).target);
    const replacement = String((edit as any).replacement ?? '');
    content = content.split(target).join(replacement);
    applied++;
  }

  fs.writeFileSync(absPath, content, 'utf8');
  return `Zastosowano ${applied} edycji w pliku ${relPath}.`;
}

function doDeleteFile(args: Record<string, unknown>): string {
  const { absPath, relPath } = resolveWorkspacePath(String(args.path || ''));
  if (!fs.existsSync(absPath)) {
    throw new Error(`Plik nie istnieje: ${relPath}`);
  }
  const st = fs.statSync(absPath);
  if (!st.isFile()) {
    throw new Error(`Usunąć można tylko pojedynczy plik (nie katalog): ${relPath}`);
  }
  fs.unlinkSync(absPath);
  return `Usunięto plik ${relPath}.`;
}

function doRunCommand(
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ text: string; isError: boolean }> {
  const command = String(args.command || '').trim();
  if (!command) {
    return Promise.resolve({ text: 'Brak komendy do uruchomienia.', isError: true });
  }
  const { absPath: cwd } = resolveWorkspacePath(String(args.cwd || '.'));
  const timeoutSec = Math.min(
    300,
    Math.max(5, Number(args.timeout_seconds) || 60)
  );

  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const proc = isWin
      ? spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ${command}`,
          ],
          { cwd, windowsHide: true }
        )
      : spawn('/bin/sh', ['-c', command], { cwd });

    let stdout = '';
    let stderr = '';
    let finished = false;
    const MAX_OUT = 24_000;

    const finish = (code: number | null, note?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const parts: string[] = [`Exit code: ${code ?? 'killed'}`];
      if (note) parts.push(note);
      if (stdout.trim()) parts.push(`STDOUT:\n${stdout.trim()}`);
      if (stderr.trim()) parts.push(`STDERR:\n${stderr.trim()}`);
      if (!stdout.trim() && !stderr.trim()) parts.push('(brak wyjścia)');
      resolve({
        text: parts.join('\n\n'),
        isError: code !== 0,
      });
    };

    const onAbort = () => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      finish(null, 'Komenda zatrzymana przez użytkownika.');
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      finish(null, `Przekroczono limit czasu (${timeoutSec}s).`);
    }, timeoutSec * 1000);

    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUT) stdout += chunk.slice(0, MAX_OUT - stdout.length);
    });
    proc.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_OUT) stderr += chunk.slice(0, MAX_OUT - stderr.length);
    });
    proc.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
    proc.on('close', (code) => {
      finish(code);
    });
  });
}
