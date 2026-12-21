import argparse
import json
import os
import sys
import wave


def load_wav_as_float32_16k(wav_path: str):
    import numpy as np

    with wave.open(wav_path, "rb") as wf:
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    if n_frames == 0 or not raw:
        return np.zeros(0, dtype=np.float32)

    if sampwidth == 2:
        audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 1:
        audio = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif sampwidth == 4:
        audio = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"Nieobsługiwana szerokość próbki WAV: {sampwidth} B")

    if n_channels > 1:
        audio = audio.reshape(-1, n_channels).mean(axis=1)

    if framerate != 16000 and len(audio) > 1:
        target_len = max(1, int(round(len(audio) * 16000.0 / framerate)))
        x_old = np.linspace(0.0, 1.0, num=len(audio), endpoint=False)
        x_new = np.linspace(0.0, 1.0, num=target_len, endpoint=False)
        audio = np.interp(x_new, x_old, audio).astype(np.float32)

    return np.ascontiguousarray(audio, dtype=np.float32)


def main() -> int:
    parser = argparse.ArgumentParser(description="On-demand local faster-whisper transcription")
    parser.add_argument("wav_path", help="Path to recorded WAV file")
    parser.add_argument("--model", default="small", help="Whisper model size (base, small, medium, large-v3-turbo)")
    parser.add_argument("--language", default="pl", help="Language code (pl, en, or auto)")
    args = parser.parse_args()

    if not os.path.isfile(args.wav_path) or os.path.getsize(args.wav_path) < 100:
        print(json.dumps({"ok": False, "error": "Nagranie jest puste lub za krótkie."}), flush=True)
        return 1

    try:
        from faster_whisper import WhisperModel

        audio = load_wav_as_float32_16k(args.wav_path)
        if len(audio) < 1600:
            print(json.dumps({"ok": True, "text": "", "language": args.language, "duration": 0.0}), flush=True)
            return 0

        threads = min(12, max(4, (os.cpu_count() or 8) // 2))
        model = WhisperModel(
            args.model,
            device="cpu",
            compute_type="int8",
            cpu_threads=threads,
        )

        lang = None if args.language in ("", "auto") else args.language
        segments, info = model.transcribe(
            audio,
            language=lang,
            beam_size=5,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 400},
            initial_prompt="TypeScript, JavaScript, Python, Luau, Blender, Three.js, Vite, VS Code, GitHub, Obsidian, MCP, ComfyUI.",
        )

        text_parts = [seg.text.strip() for seg in segments if seg.text and seg.text.strip()]
        full_text = " ".join(text_parts).strip()

        print(
            json.dumps(
                {
                    "ok": True,
                    "text": full_text,
                    "language": getattr(info, "language", lang or "auto"),
                    "duration": round(float(getattr(info, "duration", 0.0)), 2),
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), flush=True)
        return 1


if __name__ == "__main__":
    sys.exit(main())
