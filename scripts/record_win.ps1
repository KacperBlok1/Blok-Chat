param(
    [Parameter(Mandatory = $true)]
    [string]$OutputPath
)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class WinMciRecorder {
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    public static extern uint mciSendString(string command, StringBuilder buffer, int bufferSize, IntPtr hwndCallback);

    [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
    public static extern bool mciGetErrorString(uint errorCode, StringBuilder errorText, int errorTextSize);

    public static void Exec(string cmd) {
        var buf = new StringBuilder(256);
        uint err = mciSendString(cmd, buf, buf.Capacity, IntPtr.Zero);
        if (err != 0) {
            var errBuf = new StringBuilder(256);
            mciGetErrorString(err, errBuf, errBuf.Capacity);
            throw new Exception("MCI error " + err + ": " + errBuf.ToString());
        }
    }
}
"@

$opened = $false
try {
    [WinMciRecorder]::Exec("open new type waveaudio alias blokrec")
    $opened = $true
    # 16 kHz, 16-bit, mono PCM (optimal for Whisper).
    # Order matters for Windows mciwave.drv validation: channels/samplespersec/bitspersample before alignment/bytespersec.
    try {
        [WinMciRecorder]::Exec("set blokrec time format ms")
    } catch {}
    try {
        [WinMciRecorder]::Exec("set blokrec channels 1 samplespersec 16000 bitspersample 16 alignment 2 bytespersec 32000")
    } catch {
        try {
            [WinMciRecorder]::Exec("set blokrec bitspersample 16 samplespersec 16000 channels 1")
        } catch {
            # Final fallback to driver default PCM format
        }
    }
    [WinMciRecorder]::Exec("record blokrec")
    [Console]::Out.WriteLine("RECORDING_STARTED")
    [Console]::Out.Flush()

    $cmd = [Console]::In.ReadLine()
    [WinMciRecorder]::Exec("stop blokrec")

    if ($cmd -eq "STOP") {
        $dir = Split-Path -Parent $OutputPath
        if ($dir -and -not (Test-Path $dir)) {
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
        }
        if (Test-Path $OutputPath) {
            Remove-Item -Force $OutputPath -ErrorAction SilentlyContinue
        }
        [WinMciRecorder]::Exec("save blokrec `"$OutputPath`"")
        [WinMciRecorder]::Exec("close blokrec")
        $opened = $false
        [Console]::Out.WriteLine("RECORDING_SAVED")
        [Console]::Out.Flush()
    } else {
        [WinMciRecorder]::Exec("close blokrec")
        $opened = $false
        [Console]::Out.WriteLine("RECORDING_CANCELLED")
        [Console]::Out.Flush()
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    [Console]::Error.Flush()
    exit 1
} finally {
    if ($opened) {
        try { [WinMciRecorder]::Exec("close blokrec") } catch {}
    }
}
