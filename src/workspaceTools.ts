import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { estimateTokens } from './defaults';
import { QualifiedMcpTool } from './mcpManager';
import { killProcessTree, spawnCrossPlatform } from './processUtils';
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
      if (!st.isFile() || st.size > 5_000_000) return null;
      const buf = fs.readFileSync(absPath);
      if (buf.includes(0)) return null;
      return {
        relPath: relPath.replace(/\\/g, '/'),
        absPath,
        existed: true,
        originalContent: buf.toString('utf8'),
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
  const rawRoot = getWorkspaceRoot();
  if (!rawRoot) return [];
  const root = safeRealpath(path.resolve(rawRoot));
  const q = query.trim().toLowerCase();
  const matches: string[] = [];
  const visitedDirs = new Set<string>();
  const MAX_SCAN = 1500;
  let scanned = 0;

  const walk = (dir: string) => {
    if (scanned >= MAX_SCAN || matches.length >= limit * 4) return;
    const realDir = safeRealpath(dir);
    if (!isInsideRoot(root, realDir) || visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (scanned >= MAX_SCAN || matches.length >= limit * 4) break;
      const full = path.join(realDir, ent.name);
      if (ent.isDirectory() || ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            if (!IGNORED_DIRS.has(ent.name)) walk(full);
            continue;
          }
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
      }
      const realFile = safeRealpath(full);
      if (!isInsideRoot(root, realFile)) continue;
      scanned++;
      const rel = path.relative(root, realFile).replace(/\\/g, '/');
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

function hasGitRepository(startDir: string): boolean {
  let cur = startDir;
  for (let depth = 0; depth < 12; depth++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return true;
    } catch {
      // ignore
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

export function findWorkspaceMentions(query: string, limit = 18): string[] {
  const rawRoot = getWorkspaceRoot();
  if (!rawRoot) return [];
  const root = safeRealpath(path.resolve(rawRoot));
  const q = query.trim().toLowerCase().replace(/^@/, '');

  const special: string[] = [];
  if (
    hasGitRepository(root) &&
    (!q || 'git-diff'.includes(q) || 'git'.includes(q) || 'diff'.includes(q))
  ) {
    special.push('git-diff');
  }

  const dirMatches: string[] = [];
  const fileMatches: string[] = [];
  const visitedDirs = new Set<string>();
  const MAX_SCAN = 1500;
  let scanned = 0;

  const walk = (dir: string) => {
    if (scanned >= MAX_SCAN || fileMatches.length >= limit * 4) return;
    const realDir = safeRealpath(dir);
    if (!isInsideRoot(root, realDir) || visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (scanned >= MAX_SCAN || fileMatches.length >= limit * 4) break;
      const full = path.join(realDir, ent.name);
      if (ent.isDirectory() || ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(full);
          if (st.isDirectory()) {
            if (IGNORED_DIRS.has(ent.name)) continue;
            const realSub = safeRealpath(full);
            if (!isInsideRoot(root, realSub)) continue;
            const relDir = `${path.relative(root, realSub).replace(/\\/g, '/')}/`;
            if (!q || relDir.toLowerCase().includes(q)) {
              dirMatches.push(relDir);
            }
            walk(realSub);
            continue;
          }
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
      }
      const realFile = safeRealpath(full);
      if (!isInsideRoot(root, realFile)) continue;
      scanned++;
      const rel = path.relative(root, realFile).replace(/\\/g, '/');
      if (!q || rel.toLowerCase().includes(q)) {
        fileMatches.push(rel);
      }
    }
  };

  walk(root);

  const qNoSlash = q.replace(/\/+$/, '');
  dirMatches.sort((a, b) => {
    const aBase = path.basename(a.slice(0, -1)).toLowerCase();
    const bBase = path.basename(b.slice(0, -1)).toLowerCase();
    const aStarts = qNoSlash && aBase.startsWith(qNoSlash) ? 0 : 1;
    const bStarts = qNoSlash && bBase.startsWith(qNoSlash) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return a.length - b.length;
  });

  fileMatches.sort((a, b) => {
    const aBase = path.basename(a).toLowerCase();
    const bBase = path.basename(b).toLowerCase();
    const aStarts = q && aBase.startsWith(q) ? 0 : 1;
    const bStarts = q && bBase.startsWith(q) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return a.length - b.length;
  });

  const wantsFoldersFirst = q.endsWith('/');
  const maxDirs = wantsFoldersFirst ? Math.min(limit - special.length, 10) : 4;
  const pickedDirs = dirMatches.slice(0, Math.max(0, maxDirs));
  const remaining = Math.max(0, limit - special.length - pickedDirs.length);
  return wantsFoldersFirst
    ? [...special, ...pickedDirs, ...fileMatches.slice(0, remaining)]
    : [
        ...special,
        ...pickedDirs.slice(0, q ? 4 : 2),
        ...fileMatches.slice(
          0,
          Math.max(0, limit - special.length - Math.min(pickedDirs.length, q ? 4 : 2))
        ),
      ];
}

function runGitCapture(cwd: string, gitArgs: string[], timeoutMs = 5000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const MAX = 32_000;
    const proc = spawnCrossPlatform('git', gitArgs, {
      cwd,
      windowsHide: true,
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end();
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      killProcessTree(proc);
      finish(null);
    }, timeoutMs);
    proc.stdout?.setEncoding('utf8');
    proc.stderr?.setEncoding('utf8');
    proc.stdout?.on('data', (ch: string) => {
      if (stdout.length < MAX) stdout += ch.slice(0, MAX - stdout.length);
    });
    proc.stderr?.on('data', (ch: string) => {
      if (stderr.length < MAX) stderr += ch.slice(0, MAX - stderr.length);
    });
    proc.on('error', (err) => {
      stderr += err.message;
      finish(1);
    });
    proc.on('close', (code) => finish(code));
  });
}

export async function resolveWorkspaceMentionAttachment(
  target: string
): Promise<ContextAttachment> {
  const trimmed = target.trim().replace(/^@/, '');
  if (trimmed === 'git-diff') {
    const rawRoot = getWorkspaceRoot();
    if (!rawRoot) {
      throw new Error('Brak otwartego folderu (workspace) w VS Code.');
    }
    const root = safeRealpath(path.resolve(rawRoot));
    const statusRes = await runGitCapture(root, ['status', '--short']);
    if (statusRes.code !== 0 && /not a git repository/i.test(statusRes.stderr)) {
      throw new Error('Bieżący folder nie jest repozytorium Git.');
    }
    let diffRes = await runGitCapture(root, ['diff', 'HEAD', '--no-color']);
    if (diffRes.code !== 0) {
      diffRes = await runGitCapture(root, ['diff', '--no-color']);
    }
    const statusText = statusRes.stdout.trim();
    const diffText = diffRes.stdout.trim();
    const MAX_DIFF_CHARS = 24_000;
    const clippedDiff =
      diffText.length > MAX_DIFF_CHARS
        ? `${diffText.slice(0, MAX_DIFF_CHARS)}\n... [skrócono git diff z ${diffText.length} do ${MAX_DIFF_CHARS} znaków]`
        : diffText;

    const combined =
      !statusText && !clippedDiff
        ? '(Brak niezacommitowanych zmian w repozytorium Git)'
        : [
            statusText ? `# git status --short\n${statusText}` : '',
            clippedDiff ? `# git diff\n${clippedDiff}` : '',
          ]
            .filter(Boolean)
            .join('\n\n');

    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'git',
      label: 'git diff',
      language: 'diff',
      content: combined,
    };
  }

  const cleanTarget = trimmed.replace(/\/+$/, '') || '.';
  const { absPath, relPath: cleanRel } = resolveWorkspacePath(cleanTarget);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Ścieżka nie istnieje: ${cleanRel}`);
  }
  const st = fs.statSync(absPath);
  if (trimmed.endsWith('/') || st.isDirectory()) {
    if (!st.isDirectory()) {
      throw new Error(`To nie jest katalog: ${cleanRel}`);
    }
    const listing = doListFiles({ path: cleanTarget, recursive: true });
    const displayLabel =
      cleanRel === '.' ? './' : `${cleanRel.replace(/\\/g, '/')}/`;
    return {
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: 'folder',
      label: displayLabel,
      filePath: absPath,
      language: 'text',
      content: listing,
    };
  }

  return readWorkspaceFileAttachment(trimmed);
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
  line?: number,
  opts?: { allowOutsideWorkspace?: boolean }
): Promise<boolean> {
  try {
    let absPath: string;
    if (opts?.allowOutsideWorkspace) {
      absPath = path.isAbsolute(filePath)
        ? safeRealpath(path.normalize(filePath))
        : resolveWorkspacePath(filePath).absPath;
    } else {
      absPath = resolveWorkspacePath(filePath).absPath;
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

function safeRealpath(p: string): string {
  try {
    const fn = fs.realpathSync.native ?? fs.realpathSync;
    return fn(p);
  } catch {
    return path.resolve(p);
  }
}

function resolveTargetRealpath(lexicalAbs: string): string {
  if (fs.existsSync(lexicalAbs)) {
    return safeRealpath(lexicalAbs);
  }
  // For not-yet-existing files/folders (e.g. write_file), walk up to the nearest
  // existing ancestor directory, resolve symlinks/NTFS junctions on it, and re-append
  // the remaining path segments.
  const trailingSegments: string[] = [];
  let cursor = lexicalAbs;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.resolve(lexicalAbs);
    }
    trailingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const realAncestor = safeRealpath(cursor);
  return path.join(realAncestor, ...trailingSegments);
}

function normalizePathForComparison(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(realRoot: string, candidateRealPath: string): boolean {
  const normRoot = normalizePathForComparison(realRoot);
  const normCand = normalizePathForComparison(candidateRealPath);
  const rel = path.relative(normRoot, normCand);
  if (!rel) return true;
  return !(
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    rel.startsWith('../') ||
    path.isAbsolute(rel)
  );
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
  const realRoot = safeRealpath(path.resolve(root));
  const lexicalAbs = path.isAbsolute(relOrAbs)
    ? path.normalize(relOrAbs)
    : path.resolve(realRoot, relOrAbs || '.');
  const realTarget = resolveTargetRealpath(lexicalAbs);

  if (!isInsideRoot(realRoot, realTarget)) {
    throw new Error(
      `Ścieżka "${relOrAbs}" wychodzi poza otwarty folder projektu (${realRoot}).`
    );
  }
  const rel = path.relative(realRoot, realTarget);
  return { absPath: realTarget, relPath: rel || '.', root: realRoot };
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
  if (/(?:_to_path|_to_file|^save_|^write_|^export_|^delete_|^remove_|^execute_|^run_|^set_|^create_|^update_)/i.test(short)) {
    return false;
  }
  return /^(get_|list_|search_|read_|describe_|inspect_|jump_to_)/i.test(short);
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
  const visitedDirs = new Set<string>();
  const MAX = 200;

  const walk = (dir: string) => {
    if (results.length >= MAX) return;
    const realDir = safeRealpath(dir);
    if (!isInsideRoot(root, realDir) || visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= MAX) break;
      const full = path.join(realDir, ent.name);
      const realFull = safeRealpath(full);
      if (!isInsideRoot(root, realFull)) continue;

      let isDir = ent.isDirectory();
      if (ent.isSymbolicLink()) {
        try {
          isDir = fs.statSync(realFull).isDirectory();
        } catch {
          continue;
        }
      }
      if (isDir && IGNORED_DIRS.has(ent.name)) continue;
      const rel = path.relative(root, realFull).replace(/\\/g, '/');
      results.push(isDir ? `${rel}/` : rel);
      if (recursive && isDir) {
        walk(realFull);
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
  const openDoc = findOpenTextDocument(absPath);
  const raw = openDoc ? openDoc.getText() : fs.readFileSync(absPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  if (lines.length === 0) {
    return `Plik: ${relPath} (pusty plik)`;
  }
  const requestedStart = Math.max(1, Math.floor(Number(args.start_line) || 1));
  if (requestedStart > lines.length) {
    return `Plik: ${relPath} ma tylko ${lines.length} linii (żądano start_line=${requestedStart}).`;
  }
  const start = requestedStart;
  const end = Math.max(
    start,
    Math.min(
      lines.length,
      Math.floor(Number(args.end_line) || Math.min(lines.length, start + 399))
    )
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
  if (query.length > 500) {
    throw new Error('Parametr query jest zbyt długi (maks. 500 znaków).');
  }
  const { absPath, relPath, root } = resolveWorkspacePath(
    String(args.path || '.')
  );
  if (!fs.existsSync(absPath)) {
    throw new Error(`Ścieżka nie istnieje: ${relPath}`);
  }
  const isRegex = Boolean(args.is_regex);
  let matcher: RegExp | null = null;
  if (isRegex) {
    try {
      matcher = new RegExp(query, 'i');
    } catch (err: any) {
      throw new Error(
        `Niepoprawne wyrażenie regularne "${query}": ${err?.message || err}`
      );
    }
  }
  const queryLower = query.toLowerCase();

  const matches: string[] = [];
  const visitedDirs = new Set<string>();
  const MAX_MATCHES = 80;

  const scanFile = (realFull: string) => {
    try {
      const st = fs.statSync(realFull);
      if (!st.isFile() || st.size > 500_000) return;
      const buf = fs.readFileSync(realFull);
      // Skip binary files containing null bytes
      if (buf.includes(0)) return;
      const text = buf.toString('utf8');
      const lines = text.split(/\r?\n/);
      const rel = path.relative(root, realFull).replace(/\\/g, '/');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const testable = line.length > 4000 ? line.slice(0, 4000) : line;
        const hit = matcher
          ? matcher.test(testable)
          : testable.toLowerCase().includes(queryLower);
        if (hit) {
          matches.push(`${rel}:${i + 1}: ${line.trim().slice(0, 180)}`);
          if (matches.length >= MAX_MATCHES) break;
        }
      }
    } catch {
      // ignore unreadable file
    }
  };

  const walk = (dir: string) => {
    if (matches.length >= MAX_MATCHES) return;
    const realDir = safeRealpath(dir);
    if (!isInsideRoot(root, realDir) || visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (matches.length >= MAX_MATCHES) break;
      const full = path.join(realDir, ent.name);
      const realFull = safeRealpath(full);
      if (!isInsideRoot(root, realFull)) continue;

      if (ent.isDirectory() || ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(realFull);
          if (st.isDirectory()) {
            if (!IGNORED_DIRS.has(ent.name)) walk(realFull);
            continue;
          }
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
      }
      scanFile(realFull);
    }
  };

  if (fs.statSync(absPath).isFile()) {
    scanFile(absPath);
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

function findOpenTextDocument(absPath: string): vscode.TextDocument | undefined {
  const normTarget = normalizePathForComparison(absPath);
  const docs = vscode.workspace.textDocuments;
  if (!Array.isArray(docs)) return undefined;
  return docs.find(
    (d) =>
      d.uri.scheme === 'file' &&
      normalizePathForComparison(d.uri.fsPath) === normTarget
  );
}

async function writeTextRespectingOpenEditor(
  absPath: string,
  nextContent: string
): Promise<void> {
  const openDoc = findOpenTextDocument(absPath);
  if (openDoc && !openDoc.isClosed) {
    const curText = openDoc.getText();
    const fullRange = new vscode.Range(
      openDoc.positionAt(0),
      openDoc.positionAt(curText.length)
    );
    const wsEdit = new vscode.WorkspaceEdit();
    wsEdit.replace(openDoc.uri, fullRange, nextContent);
    const applied = await vscode.workspace.applyEdit(wsEdit);
    if (applied) {
      await openDoc.save();
      return;
    }
  }
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, nextContent, 'utf8');
}

async function doWriteFile(args: Record<string, unknown>): Promise<string> {
  const { absPath, relPath } = resolveWorkspacePath(String(args.path || ''));
  const content = String(args.content ?? '');
  const existed = fs.existsSync(absPath);
  await writeTextRespectingOpenEditor(absPath, content);
  const lineCount = content.split(/\r?\n/).length;
  return `${existed ? 'Nadpisano' : 'Utworzono'} plik ${relPath} (${lineCount} linii).`;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

interface EditMatchSpan {
  start: number;
  end: number;
  count: number;
  transformReplacement?: (repLf: string) => string;
}

function findUniqueEditSpan(
  haystackLf: string,
  targetLf: string
): EditMatchSpan {
  // Tier 1: Exact character-level LF match
  const exactCount = countOccurrences(haystackLf, targetLf);
  if (exactCount > 1) {
    return { start: -1, end: -1, count: exactCount };
  }
  if (exactCount === 1) {
    const pos = haystackLf.indexOf(targetLf);
    return { start: pos, end: pos + targetLf.length, count: 1 };
  }

  // Build line offset table for line-level fallback matchers
  const hayLines = haystackLf.split('\n');
  const lineStarts: number[] = new Array(hayLines.length);
  const lineEnds: number[] = new Array(hayLines.length);
  let cursor = 0;
  for (let i = 0; i < hayLines.length; i++) {
    lineStarts[i] = cursor;
    lineEnds[i] = cursor + hayLines[i].length;
    cursor = lineEnds[i] + 1;
  }

  const hasTrailingNewline = targetLf.endsWith('\n') && targetLf.length > 1;
  const coreTarget = hasTrailingNewline ? targetLf.slice(0, -1) : targetLf;
  const targetLines = coreTarget.split('\n');
  const mLen = targetLines.length;
  if (mLen === 0 || mLen > hayLines.length) {
    return { start: -1, end: -1, count: 0 };
  }

  const computeSpanEnd = (lastLineIdx: number): number => {
    const rawEnd = lineEnds[lastLineIdx];
    return hasTrailingNewline && rawEnd < haystackLf.length
      ? rawEnd + 1
      : rawEnd;
  };

  // Tier 2: Trailing-whitespace-tolerant line match (preserves exact indentation)
  const targetRTrim = targetLines.map((l) => l.replace(/[ \t]+$/g, ''));
  const hayRTrim = hayLines.map((l) => l.replace(/[ \t]+$/g, ''));
  const tier2Hits: number[] = [];
  for (let i = 0; i <= hayLines.length - mLen; i++) {
    let ok = true;
    for (let j = 0; j < mLen; j++) {
      if (hayRTrim[i + j] !== targetRTrim[j]) {
        ok = false;
        break;
      }
    }
    if (ok) tier2Hits.push(i);
  }
  if (tier2Hits.length > 1) {
    return { start: -1, end: -1, count: tier2Hits.length };
  }
  if (tier2Hits.length === 1) {
    const hit = tier2Hits[0];
    return {
      start: lineStarts[hit],
      end: computeSpanEnd(hit + mLen - 1),
      count: 1,
    };
  }

  // Tier 3: Indentation-offset tolerant match (requires >= 2 non-empty lines to prevent single-brace false positives)
  const nonEmptyTargetIndices: number[] = [];
  for (let j = 0; j < mLen; j++) {
    if (targetLines[j].trim().length > 0) nonEmptyTargetIndices.push(j);
  }
  if (nonEmptyTargetIndices.length < 2) {
    return { start: -1, end: -1, count: 0 };
  }

  const targetTrimmed = targetLines.map((l) => l.trim());
  const hayTrimmed = hayLines.map((l) => l.trim());
  const tier3Hits: number[] = [];
  for (let i = 0; i <= hayLines.length - mLen; i++) {
    let ok = true;
    for (let j = 0; j < mLen; j++) {
      if (hayTrimmed[i + j] !== targetTrimmed[j]) {
        ok = false;
        break;
      }
    }
    if (ok) tier3Hits.push(i);
  }
  if (tier3Hits.length > 1) {
    return { start: -1, end: -1, count: tier3Hits.length };
  }
  if (tier3Hits.length === 1) {
    const hit = tier3Hits[0];
    const anchorIdx = nonEmptyTargetIndices[0];
    const fileIndent = /^([ \t]*)/.exec(hayLines[hit + anchorIdx])?.[1] ?? '';
    const targetIndent =
      /^([ \t]*)/.exec(targetLines[anchorIdx])?.[1] ?? '';
    const allTargetSharePrefix = nonEmptyTargetIndices.every((j) =>
      targetLines[j].startsWith(targetIndent)
    );

    return {
      start: lineStarts[hit],
      end: computeSpanEnd(hit + mLen - 1),
      count: 1,
      transformReplacement:
        fileIndent !== targetIndent && allTargetSharePrefix
          ? (repLf: string) => {
              const repHasTrail = repLf.endsWith('\n') && repLf.length > 0;
              const repCore = repHasTrail ? repLf.slice(0, -1) : repLf;
              const shifted = repCore
                .split('\n')
                .map((line) => {
                  if (!line.trim()) return '';
                  if (line.startsWith(targetIndent)) {
                    return fileIndent + line.slice(targetIndent.length);
                  }
                  return fileIndent + line;
                })
                .join('\n');
              return repHasTrail ? `${shifted}\n` : shifted;
            }
          : undefined,
    };
  }

  return { start: -1, end: -1, count: 0 };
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

  const openDoc = findOpenTextDocument(absPath);
  const rawOriginal = openDoc
    ? openDoc.getText()
    : fs.readFileSync(absPath, 'utf8');
  const usesCrlf = rawOriginal.includes('\r\n');
  const initialLf = rawOriginal.replace(/\r\n/g, '\n');
  let workingLf = initialLf;

  for (let i = 0; i < edits.length; i++) {
    const rawTarget = String((edits[i] as any)?.target ?? '');
    const rawReplacement = String((edits[i] as any)?.replacement ?? '');
    const targetLf = rawTarget.replace(/\r\n/g, '\n');
    const replacementLf = rawReplacement.replace(/\r\n/g, '\n');

    if (!targetLf) {
      throw new Error(`Edycja #${i + 1} ma puste pole target.`);
    }

    const match = findUniqueEditSpan(workingLf, targetLf);
    if (match.count === 0) {
      const existedInitially =
        findUniqueEditSpan(initialLf, targetLf).count > 0;
      throw new Error(
        existedInitially
          ? `Edycja #${i + 1} w ${relPath} nachodzi na wcześniejszą zmianę z tej samej tablicy edits (fragment został już zmodyfikowany przez poprzednią edycję).`
          : `Nie znaleziono dokładnego fragmentu target w ${relPath} (edycja #${i + 1}): "${targetLf.slice(0, 120)}"`
      );
    }
    if (match.count > 1) {
      throw new Error(
        `Fragment target w ${relPath} (edycja #${i + 1}) występuje ${match.count} razy — dołącz więcej sąsiednich linii kontekstu, aby zmiana była jednoznaczna.`
      );
    }

    const effectiveReplacement = match.transformReplacement
      ? match.transformReplacement(replacementLf)
      : replacementLf;
    workingLf =
      workingLf.slice(0, match.start) +
      effectiveReplacement +
      workingLf.slice(match.end);
  }

  const finalContent = usesCrlf
    ? workingLf.replace(/\n/g, '\r\n')
    : workingLf;
  await writeTextRespectingOpenEditor(absPath, finalContent);
  return `Zastosowano ${edits.length} edycji w pliku ${relPath}.`;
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
  if (signal?.aborted) {
    return Promise.resolve({
      text: 'Exit code: killed\n\nKomenda zatrzymana przez użytkownika.',
      isError: true,
    });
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
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-Command',
            `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ${command}`,
          ],
          {
            cwd,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        )
      : spawn('/bin/sh', ['-c', command], {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });

    let stdout = '';
    let stderr = '';
    let finished = false;
    let timer: NodeJS.Timeout | undefined;
    const MAX_OUT = 24_000;

    const finish = (code: number | null, note?: string) => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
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
      killProcessTree(proc);
      finish(null, 'Komenda zatrzymana przez użytkownika.');
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      killProcessTree(proc);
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
