import {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  spawn,
  SpawnOptionsWithoutStdio,
  spawnSync,
} from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Terminates a child process together with all of its descendant processes.
 * On Windows, plain `proc.kill()` only terminates the top-level wrapper
 * (`powershell.exe`, `cmd.exe`, `uv.exe`), leaving child `python.exe` / `node.exe`
 * processes orphaned in the background. `taskkill /T /F` kills the whole tree.
 */
export function killProcessTree(
  proc: ChildProcess | null | undefined,
  opts?: { sync?: boolean }
): void {
  if (!proc) return;
  const pid = proc.pid;
  const stillRunning = proc.exitCode === null && proc.signalCode === null;
  if (!pid || !stillRunning) return;

  try {
    if (process.platform === 'win32') {
      if (opts?.sync) {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 4000,
        });
      } else {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.on('error', () => {
          try {
            proc.kill();
          } catch {
            // ignore
          }
        });
      }
      return;
    }

    try {
      // Negative PID sends signal to the Unix process group if detached/grouped
      process.kill(-pid, opts?.sync ? 'SIGKILL' : 'SIGTERM');
    } catch {
      proc.kill(opts?.sync ? 'SIGKILL' : 'SIGTERM');
    }
  } catch {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }
}

function findWindowsCommandOnPath(
  cmd: string,
  cwd?: string,
  env?: NodeJS.ProcessEnv
): string | null {
  const hasDir =
    path.isAbsolute(cmd) || cmd.includes('\\') || cmd.includes('/');
  const ext = path.extname(cmd);
  const pathExts = ext
    ? ['']
    : ['.exe', '.com', '.cmd', '.bat'];

  const searchDirs: string[] = [];
  if (hasDir) {
    const base = path.isAbsolute(cmd)
      ? cmd
      : path.resolve(cwd || process.cwd(), cmd);
    for (const pe of pathExts) {
      const candidate = base + pe;
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore
      }
    }
    return null;
  }

  if (cwd) searchDirs.push(cwd);
  const rawPath =
    env?.PATH || env?.Path || process.env.PATH || process.env.Path || '';
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim().replace(/^"+|"+$/g, '');
    if (trimmed) searchDirs.push(trimmed);
  }

  for (const dir of searchDirs) {
    for (const pe of pathExts) {
      const candidate = path.join(dir, cmd + pe);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

function quoteCmdExeToken(token: string): string {
  if (!token) return '""';
  const clean = token.replace(/[\r\n]+/g, ' ');
  if (!/[\s"&|<>^()!]/.test(clean)) {
    return clean;
  }
  // Escape internal quotes and trailing backslashes for MSVCRT argument parser
  const escaped = clean
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Cross-platform `spawn` that cleanly handles Windows `.cmd`/`.bat` shims
 * (such as `npx`, `npm`, `pnpm`, `yarn`, `uvx`) without `ENOENT` or `EINVAL`,
 * while spawning real `.exe` binaries (`uv.exe`, `python.exe`, `node.exe`)
 * directly without a `cmd.exe` wrapper.
 */
export function spawnCrossPlatform(
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio = {}
): ChildProcessWithoutNullStreams {
  if (process.platform !== 'win32') {
    return spawn(command, args, {
      ...options,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  const cwdStr =
    typeof options.cwd === 'string'
      ? options.cwd
      : options.cwd instanceof URL
        ? options.cwd.pathname
        : undefined;
  const resolved = findWindowsCommandOnPath(command, cwdStr, options.env);
  const target = resolved || command;
  const isBatchShim =
    /\.(cmd|bat)$/i.test(target) ||
    (!resolved && /^(npx|npm|pnpm|yarn|bunx|uvx|corepack)$/i.test(command));

  if (!isBatchShim) {
    return spawn(target, args, {
      ...options,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: options.windowsHide ?? true,
      shell: false,
    });
  }

  const comspec = process.env.ComSpec || 'cmd.exe';
  const cmdLine = [
    quoteCmdExeToken(target),
    ...args.map((a) => quoteCmdExeToken(String(a))),
  ].join(' ');

  return spawn(comspec, ['/d', '/s', '/c', `"${cmdLine}"`], {
    ...options,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: options.windowsHide ?? true,
    windowsVerbatimArguments: true,
    shell: false,
  });
}
