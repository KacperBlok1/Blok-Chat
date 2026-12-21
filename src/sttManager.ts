import { ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { killProcessTree, spawnCrossPlatform } from './processUtils';
import { SttSettings, SttStatus } from './types';

const RECORDER_START_TIMEOUT_MS = 15_000;
const WHISPER_TIMEOUT_MS = 180_000;

function safeUnlink(filePath: string | null): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

/**
 * Strictly on-demand local Speech-to-Text manager:
 * - Zero background daemon or idle processes
 * - Records via built-in Windows winmm.dll (no ffmpeg needed)
 * - Transcribes via `uv run --with faster-whisper` on CPU (0 MB VRAM), then immediately exits
 * - Tree-kills any running process on cancel or VS Code shutdown
 */
export class SttManager {
  private recorderProc: ChildProcessWithoutNullStreams | null = null;
  private transcribeProc: ChildProcessWithoutNullStreams | null = null;
  private currentWavPath: string | null = null;
  private status: SttStatus = { state: 'idle' };
  private onStatusChange?: (status: SttStatus) => void;
  private stopResolve?: (saved: boolean) => void;
  private cancelled = false;
  private transitionBusy = false;

  constructor(private readonly extensionPath: string) {}

  setOnStatusChange(cb: (status: SttStatus) => void): void {
    this.onStatusChange = cb;
  }

  getStatus(): SttStatus {
    return this.status;
  }

  wasCancelled(): boolean {
    return this.cancelled;
  }

  private setStatus(next: SttStatus): void {
    this.status = next;
    this.onStatusChange?.(next);
  }

  async startRecording(): Promise<void> {
    if (
      this.status.state !== 'idle' ||
      this.transitionBusy ||
      this.recorderProc ||
      this.transcribeProc
    ) {
      throw new Error('Nagrywanie lub transkrypcja jest już w toku.');
    }
    if (process.platform !== 'win32') {
      throw new Error(
        'Wbudowane nagrywanie bez zewnętrznych zależności obsługuje obecnie system Windows.'
      );
    }

    const scriptPath = path.join(
      this.extensionPath,
      'scripts',
      'record_win.ps1'
    );
    if (!fs.existsSync(scriptPath)) {
      throw new Error(`Brak skryptu nagrywania: ${scriptPath}`);
    }

    this.transitionBusy = true;
    const wavPath = path.join(
      os.tmpdir(),
      `blok-chat-stt-${process.pid}-${Date.now()}.wav`
    );
    this.cancelled = false;
    this.currentWavPath = wavPath;

    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawnCrossPlatform(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            scriptPath,
            '-OutputPath',
            wavPath,
          ],
          { windowsHide: true }
        );

        this.recorderProc = proc;
        let started = false;
        let settled = false;
        let stdoutLineBuf = '';
        let stderrBuf = '';

        const settleStart = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(startTimer);
          if (err) reject(err);
          else resolve();
        };

        const startTimer = setTimeout(() => {
          if (!started) {
            killProcessTree(proc);
            if (this.recorderProc === proc) this.recorderProc = null;
            safeUnlink(this.currentWavPath);
            this.currentWavPath = null;
            this.setStatus({ state: 'idle' });
            settleStart(
              new Error(
                'Przekroczono czas oczekiwania (15s) na uruchomienie mikrofonu.'
              )
            );
          }
        }, RECORDER_START_TIMEOUT_MS);

        proc.stdout.setEncoding('utf8');
        proc.stderr.setEncoding('utf8');

        const handleStdoutLine = (line: string) => {
          if (!started && line.includes('RECORDING_STARTED')) {
            started = true;
            this.setStatus({
              state: 'recording',
              startedAt: Date.now(),
              message: 'Nagrywam mikrofon... kliknij ponownie, aby zakończyć',
            });
            settleStart();
          }
          if (line.includes('RECORDING_SAVED')) {
            const r = this.stopResolve;
            this.stopResolve = undefined;
            r?.(true);
          }
          if (line.includes('RECORDING_CANCELLED')) {
            const r = this.stopResolve;
            this.stopResolve = undefined;
            r?.(false);
          }
        };

        proc.stdout.on('data', (chunk: string) => {
          stdoutLineBuf += chunk;
          let nlIdx: number;
          while ((nlIdx = stdoutLineBuf.indexOf('\n')) !== -1) {
            const line = stdoutLineBuf.slice(0, nlIdx).trim();
            stdoutLineBuf = stdoutLineBuf.slice(nlIdx + 1);
            if (line) handleStdoutLine(line);
          }
        });

        proc.stderr.on('data', (chunk: string) => {
          stderrBuf += chunk;
        });

        proc.on('error', (err) => {
          if (this.recorderProc === proc) this.recorderProc = null;
          this.setStatus({ state: 'idle' });
          if (!started) settleStart(err);
          const r = this.stopResolve;
          this.stopResolve = undefined;
          r?.(false);
        });

        proc.on('close', (code) => {
          if (stdoutLineBuf.trim()) {
            handleStdoutLine(stdoutLineBuf.trim());
            stdoutLineBuf = '';
          }
          if (this.recorderProc === proc) this.recorderProc = null;

          if (!started) {
            this.setStatus({ state: 'idle' });
            safeUnlink(this.currentWavPath);
            this.currentWavPath = null;
            settleStart(
              new Error(
                stderrBuf.trim() ||
                  `Nie udało się uruchomić mikrofonu (kod ${code}). Sprawdź, czy mikrofon jest podłączony.`
              )
            );
          } else if (this.stopResolve) {
            const r = this.stopResolve;
            this.stopResolve = undefined;
            r(Boolean(this.currentWavPath && fs.existsSync(this.currentWavPath)));
          } else if (this.status.state === 'recording') {
            // Unexpected recorder crash mid-recording: reset state cleanly to prevent deadlock
            safeUnlink(this.currentWavPath);
            this.currentWavPath = null;
            this.transitionBusy = false;
            this.setStatus({ state: 'idle' });
          }
        });
      });
    } finally {
      this.transitionBusy = false;
    }
  }

  async stopAndTranscribe(settings: SttSettings): Promise<string> {
    if (
      this.status.state !== 'recording' ||
      !this.recorderProc ||
      this.transitionBusy
    ) {
      return '';
    }

    this.transitionBusy = true;
    const procToStop = this.recorderProc;
    const wavPath = this.currentWavPath;

    let saved = false;
    try {
      saved = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          if (this.stopResolve) {
            const r = this.stopResolve;
            this.stopResolve = undefined;
            r(Boolean(wavPath && fs.existsSync(wavPath)));
          }
        }, 5000);

        this.stopResolve = (ok: boolean) => {
          clearTimeout(timer);
          resolve(ok);
        };

        try {
          procToStop.stdin.write('STOP\n');
        } catch {
          const r = this.stopResolve;
          this.stopResolve = undefined;
          r?.(false);
        }
      });
    } finally {
      // Ensure recorder process tree is completely gone
      killProcessTree(procToStop);
      if (this.recorderProc === procToStop) {
        this.recorderProc = null;
      }
    }

    if (this.cancelled) {
      safeUnlink(wavPath);
      this.currentWavPath = null;
      this.transitionBusy = false;
      this.setStatus({ state: 'idle' });
      return '';
    }

    if (!saved || !wavPath || !fs.existsSync(wavPath)) {
      safeUnlink(wavPath);
      this.currentWavPath = null;
      this.transitionBusy = false;
      this.setStatus({ state: 'idle' });
      throw new Error('Nie zapisano nagrania audio.');
    }

    this.setStatus({
      state: 'transcribing',
      startedAt: Date.now(),
      message: `Transkrybuję lokalnie (faster-whisper ${settings.model}, CPU)...`,
    });
    this.transitionBusy = false;

    try {
      const text = await this.runWhisperOnce(wavPath, settings);
      return text;
    } finally {
      safeUnlink(wavPath);
      this.currentWavPath = null;
      this.setStatus({ state: 'idle' });
    }
  }

  private runWhisperOnce(
    wavPath: string,
    settings: SttSettings
  ): Promise<string> {
    const pyScript = path.join(
      this.extensionPath,
      'scripts',
      'stt_transcribe.py'
    );
    if (!fs.existsSync(pyScript)) {
      return Promise.reject(
        new Error(`Brak skryptu transkrypcji: ${pyScript}`)
      );
    }

    return new Promise<string>((resolve, reject) => {
      const proc = spawnCrossPlatform(
        'uv',
        [
          'run',
          '--quiet',
          '--with',
          'faster-whisper',
          'python',
          pyScript,
          wavPath,
          '--model',
          settings.model || 'small',
          '--language',
          settings.language || 'pl',
        ],
        {
          windowsHide: true,
          env: {
            ...process.env,
            PYTHONIOENCODING: 'utf-8',
            HF_HUB_DISABLE_TELEMETRY: '1',
            HF_HUB_DISABLE_SYMLINKS_WARNING: '1',
          },
        }
      );

      this.transcribeProc = proc;
      let stdoutBuf = '';
      let stderrBuf = '';
      let finished = false;

      const finishOnce = (fn: () => void) => {
        if (finished) return;
        finished = true;
        clearTimeout(whisperTimer);
        fn();
      };

      const whisperTimer = setTimeout(() => {
        killProcessTree(proc);
        if (this.transcribeProc === proc) this.transcribeProc = null;
        finishOnce(() =>
          reject(
            new Error(
              `Przekroczono limit czasu transkrypcji (${Math.round(WHISPER_TIMEOUT_MS / 1000)}s).`
            )
          )
        );
      }, WHISPER_TIMEOUT_MS);

      proc.stdout.setEncoding('utf8');
      proc.stderr.setEncoding('utf8');
      proc.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
      });
      proc.stderr.on('data', (chunk: string) => {
        stderrBuf = (stderrBuf + chunk).slice(-3000);
      });

      proc.on('error', (err) => {
        if (this.transcribeProc === proc) this.transcribeProc = null;
        finishOnce(() =>
          reject(
            new Error(
              `Nie udało się uruchomić uv / faster-whisper: ${err.message}`
            )
          )
        );
      });

      proc.on('close', (code) => {
        if (this.transcribeProc === proc) this.transcribeProc = null;
        finishOnce(() => {
          if (this.cancelled) {
            resolve('');
            return;
          }
          // Parse the last JSON line from stdout
          const lines = stdoutBuf
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          for (let i = lines.length - 1; i >= 0; i--) {
            try {
              const parsed = JSON.parse(lines[i]);
              if (parsed && typeof parsed.ok === 'boolean') {
                if (parsed.ok) {
                  resolve(String(parsed.text || '').trim());
                  return;
                }
                reject(new Error(parsed.error || 'Błąd transkrypcji Whisper.'));
                return;
              }
            } catch {
              // continue scanning
            }
          }
          if (code !== 0) {
            reject(
              new Error(
                stderrBuf.trim().slice(-500) ||
                  `faster-whisper zakończył się błędem (kod ${code}).`
              )
            );
          } else {
            resolve('');
          }
        });
      });
    });
  }

  cancel(sync = false): void {
    this.cancelled = true;
    this.transitionBusy = false;
    if (this.stopResolve) {
      const r = this.stopResolve;
      this.stopResolve = undefined;
      r(false);
    }
    if (this.recorderProc) {
      try {
        this.recorderProc.stdin.write('CANCEL\n');
      } catch {
        // ignore
      }
      killProcessTree(this.recorderProc, { sync });
      this.recorderProc = null;
    }
    if (this.transcribeProc) {
      killProcessTree(this.transcribeProc, { sync });
      this.transcribeProc = null;
    }
    safeUnlink(this.currentWavPath);
    this.currentWavPath = null;
    this.setStatus({ state: 'idle' });
  }

  dispose(): void {
    this.cancel(true);
  }
}
