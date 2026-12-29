# OMFP Opt-In Whisper MLX + pyannote (MacBook)

Local Apple Silicon speech-to-text and speaker diarization for OMFP, following the `~/whisper-mlx` stack — replacing
undocumented Codex/Claude voice endpoints with an opt-in, fully local MacBook MLX backend.

## Models

- **Speech-to-text**: `mlx-community/whisper-large-v3-mlx` (latest full OpenAI Whisper Large v3, 1.55B parameters, 32
  encoder + 32 decoder layers, running on Apple Silicon GPU via MLX with `condition_on_previous_text=False` and
  `hallucination_silence_threshold=1.0`).
- **Speaker diarization (optional, on-demand)**: `pyannote/speaker-diarization-community-1` running in parallel with
  Whisper MLX (`ThreadPoolExecutor`), decoding audio via `ffmpeg` to bypass `torchcodec` and assigning deterministic
  speaker names alongside speaker IDs.

## HuggingFace Token (Diarization Only)

Plain transcription (`diarize: false`) uses the public MIT-licensed Whisper Large v3 MLX weights and requires **no
HuggingFace token**.

When `diarize: true` is requested, the MacBook worker resolves the HuggingFace token at runtime in order (never logging
or printing plaintext):

1. `HF_TOKEN` environment variable
2. `rageveil show huggingface.co/doma@doma.dev/Big_Token_Doma` (configurable via `voice.hfTokenRageveilPath` or
   `OMFP_WHISPER_HF_RAGEVEIL_PATH`)
3. `huggingface_hub` / `~/.cache/huggingface/token`

Accept the pyannote model terms once on HuggingFace:

- `https://huggingface.co/pyannote/speaker-diarization-community-1`
- `https://huggingface.co/pyannote/segmentation-3.0`

## Setup on Apple Silicon MacBook (`septnesis`)

If you already have `~/whisper-mlx/.venv` installed with `mlx-whisper` and `pyannote-audio`, OMFP finds it
automatically. Otherwise:

```bash
cd contrib/whisper-mlx
./install
# Optional: keep Whisper warm on 127.0.0.1:7469 via macOS LaunchAgent
./install-service install
```

## Opting In (`~/.config/omfp/init.ts`)

Voice recognition is **off by default**. Opt in inside `~/.config/omfp/init.ts` and run `:reload-init`:

```ts
import flavor from "@omfp/flavor";

export default (ctx) => {
  // On your Apple Silicon MacBook (auto-discovers ~/whisper-mlx/.venv and lazily manages a shared loopback server):
  ctx.plugin(flavor, { voice: true });

  // Or connect to a persistent LaunchAgent (or an SSH-tunneled MacBook server from a Linux host like Dune):
  // ctx.plugin(flavor, {
  //   voice: {
  //     endpoint: "http://127.0.0.1:7469",
  //   },
  // });
};
```

### Forwarding from a Remote Linux OMFP Host (e.g. Dune -> MacBook)

Run the persistent server on your MacBook (`./install-service install`) and reverse-forward port `7469` over SSH:

```bash
ssh -NT -R 127.0.0.1:7469:127.0.0.1:7469 dune
```

Then opt in on Dune with `voice: { endpoint: "http://127.0.0.1:7469" }` (or `OMFP_WHISPER_ENDPOINT`). Workspace audio
files on Dune are uploaded over the loopback tunnel to your MacBook, transcribed on Apple Silicon MLX, and returned to
any calling agent (`transcribe_audio`) or browser dictation session (`:dictate`).

## Agent Tool: `transcribe_audio`

Once opted in, every agent in every workspace (Pi, Claude, Codex, Antigravity) can call `transcribe_audio`:

```json
{
  "path": "recordings/standup.m4a",
  "diarize": true,
  "format": "timestamped",
  "wordLevel": true
}
```
