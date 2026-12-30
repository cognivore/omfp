# OMFP Opt-In GPU-Pooled Whisper + pyannote (MacBook MLX & Linux CUDA Fleet)

Opt-in GPU speech-to-text and parallel speaker diarization for OMFP, following the `~/whisper-mlx` stack — replacing
undocumented Codex/Claude voice endpoints with a pooled GPU fleet spanning Apple Silicon MacBooks (`mlx-whisper`) and
Linux NVIDIA CUDA / AMD ROCm GPU peers (`faster-whisper` / `openai-whisper`), while CPU-only servers (such as Dune)
delegate strictly to GPU peers.

## Models

- **Speech-to-text**:
  - Apple Silicon MLX (`septnesis`): `mlx-community/whisper-large-v3-mlx` (latest full OpenAI Whisper Large v3, 1.55B
    parameters, 32 encoder + 32 decoder layers, `condition_on_previous_text=False`,
    `hallucination_silence_threshold=1.0`).
  - Linux CUDA / ROCm GPU peers (`electabuzz`, `togepi`, …): automatically maps `mlx-community/whisper-large-v3-mlx` to
    Whisper `large-v3` on `faster-whisper` (CTranslate2), choosing `int8_float16` automatically on older/low-VRAM GPUs
    (Pascal/Maxwell or `< 6 GB` VRAM) and `float16` on Turing/Ampere+ GPUs with `>= 6 GB` VRAM.
- **Speaker diarization (optional, on-demand)**: `pyannote/speaker-diarization-community-1` running in parallel with
  Whisper (`ThreadPoolExecutor`), decoding audio via `ffmpeg` to bypass `torchcodec`, keeping pyannote on CPU in
  parallel when GPU VRAM is `< 7.5 GB` (with automatic CUDA OOM fallback), and assigning deterministic speaker names
  alongside speaker IDs.

## HuggingFace Token (Diarization Only)

Plain transcription (`diarize: false`) uses public Whisper Large v3 weights and requires **no HuggingFace token**.

When `diarize: true` is requested, the GPU pool prefers `diarizationReady` nodes, which resolve the HuggingFace token
at runtime in order (never logging or printing plaintext):

1. `HF_TOKEN` environment variable
2. `OMFP_WHISPER_HF_TOKEN_FILE` (mode-`0600` secret file, e.g. via Agenix on NixOS)
3. `rageveil show huggingface.co/doma@doma.dev/Big_Token_Doma` (configurable via `voice.hfTokenRageveilPath` or
   `OMFP_WHISPER_HF_RAGEVEIL_PATH`)
4. `huggingface_hub` / `~/.cache/huggingface/token`

Accept the pyannote model terms once on HuggingFace:

- `https://huggingface.co/pyannote/speaker-diarization-community-1`
- `https://huggingface.co/pyannote/segmentation-3.0`

## Setup on Apple Silicon MacBook (`septnesis`)

If you already have `~/whisper-mlx/.venv` installed with `mlx-whisper` and `pyannote-audio`, OMFP discovers it
automatically. Otherwise:

```bash
cd contrib/whisper-mlx
./install
# Optional: keep Whisper warm on 127.0.0.1:7469 via macOS LaunchAgent
./install-service install
```

## Setup on Linux CUDA GPU Peers (`electabuzz`, `togepi`, …)

On NixOS or Linux GPU nodes, install Python 3.12 + `ffmpeg` + CUDA libraries and create `/opt/omfp-whisper-gpu/.venv`
(or `~/whisper-gpu/.venv`) using `requirements-cuda.txt`:

```bash
python3 -m venv /opt/omfp-whisper-gpu/.venv
/opt/omfp-whisper-gpu/.venv/bin/pip install -r contrib/whisper-mlx/requirements-cuda.txt
```

Start the worker over loopback (or tunnel it to Dune):

```bash
/opt/omfp-whisper-gpu/.venv/bin/python ui/packages/flavor/src/voice/python/whisper_mlx_server.py \
  --host 127.0.0.1 --port 7469 --token-file /run/omfp-whisper-gpu/token
```

## Opting In & GPU Pooling (`~/.config/omfp/init.ts`)

Voice recognition is **off by default**. Opt in inside `~/.config/omfp/init.ts` and run `:reload-init`:

```ts
import { hostname } from "node:os";
import flavor from "@omfp/flavor";

export default (ctx) => {
  ctx.plugin(flavor, {
    voice: {
      // Dune is CPU-only: strictly delegate and pool across peered GPU nodes.
      local: !hostname().toLowerCase().startsWith("dune"),
    },
  });
};
```

### Automatic Peer Discovery & Load Pooling

- **OMFP Buddy Peers (`~/.config/omfp/buddy.json`)**: any peered OMFP daemon running `voice` on a GPU node (e.g.
  `septnesis`) is automatically discovered and pooled over authenticated WebSocket chunked async RPCs
  (`voice.job_start` / `voice.job_chunk` / `voice.job_poll` / `voice.job_cancel`).
- **Additional HTTP GPU Workers (`~/.config/omfp/voice-peers.json` or `OMFP_WHISPER_ENDPOINTS`)**: hot-reloaded by
  mtime without restarting OMFP:

```json
{
  "peers": [
    { "name": "electabuzz", "kind": "http", "url": "http://127.0.0.1:7471", "tokenFile": "~/.config/omfp/whisper-electabuzz.token" },
    { "name": "togepi", "kind": "http", "url": "http://127.0.0.1:7472", "tokenFile": "~/.config/omfp/whisper-togepi.token" }
  ]
}
```

Concurrent requests automatically spread across all healthy GPUs by lowest live load (`activeJobs + queueDepth`),
`diarize: true` prefers `diarizationReady` GPUs, and unreachable workers fail over cleanly with circuit-breaker
cooldowns.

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
