# OMFP Opt-In GPU-Pooled Whisper + Speaker Diarization (MacBook MLX & Linux CUDA Fleet)

AI-assisted update (speaker diarization, setup and measurements): model claude-fable-5-2; reasoning effort max.

Opt-in GPU speech-to-text and speaker diarization for OMFP, following the `~/whisper-mlx` stack — replacing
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
- **Speaker diarization**: NVIDIA Nemotron 3 Diarization (`nvidia/Nemotron-3-Diarization`, released September 2026,
  100M parameters, OpenMDW 1.1 licence, not gated, at most 8 speakers). Apple Silicon loads its MLX conversion
  (`mlx-community/Nemotron-3-Diarization`) through `mlx-audio`; CUDA/ROCm peers load the original weights through
  `transformers` with torch. It needs seconds per hour of audio, so it runs before Whisper. Speaker turns get
  deterministic speaker names alongside speaker IDs.
- **pyannote for what Nemotron cannot serve**: `pyannote/speaker-diarization-community-1` runs (decoding audio via
  `ffmpeg` to bypass `torchcodec`, on CPU when GPU VRAM is `< 7.5 GB`, with an automatic CUDA OOM fallback) when
  `numSpeakers` exceeds 8, when the worker has no Nemotron runtime, when it is the
  configured `diarizationModel`, and to recount a recording in which Nemotron detects six or more speakers (its
  speakers are used if it finds more than 8). Every result names the model that labelled the speakers
  (`diarizationModel`, `diarizationRuntime`) and why pyannote stepped in (`diarizationFallback`).
- **One model on a small GPU at a time**: Whisper runs through CTranslate2 on CUDA, which cannot use memory that
  PyTorch has cached. A diarization model therefore borrows the GPU for its run only: it is kept on the CPU
  between requests, and its cached GPU memory is released when the run ends. On a CUDA/ROCm card of 7.5 GB to
  under 12 GB (an 8 GB laptop GPU), pyannote finishes before Whisper starts instead of running beside it. If
  Whisper still runs out of GPU memory because another program holds it, the worker releases what it holds and
  retries once as `int8_float16`, then fails with `gpu_out_of_memory` so the pool can try another worker.

- **Nothing held while idle**: the server loads a model when a request first needs it and unloads every model
  after 10 minutes without a request (`voice: { idleUnloadSeconds }`, `--idle-unload-seconds` or
  `OMFP_WHISPER_IDLE_UNLOAD_SECONDS`; `0` keeps them loaded). On an Apple M5 Max a worker that held 7.2 GB after
  a diarized request was back to 0.2 GB after the idle period, and the next request took 5 seconds to load the
  models again. `GET /health` lists the models a worker holds.

### Why both models

Measured on an Apple M5 Max with this worker (`mlx-audio` 0.6.13, `pyannote-audio` 4.0.4 for the comparison), on
public recordings outside both models' published training sets: 9 Earnings-21 calls (5.5 h, 2 to 19 speakers) and
6 AMI test meetings (3 h, 4 speakers, headset mix and far-field).

| Measure | Nemotron 3 Diarization | pyannote community-1 |
| --- | --- | --- |
| Words attributed to the right speaker, calls with up to 8 speakers (5 calls, 19,067 words) | 96.0% | 95.8% |
| Words attributed to the right speaker, calls with 9 to 19 speakers (4 calls, 31,969 words) | 81.4% | 97.1% |
| Words attributed to the right speaker, AMI meetings, forced-alignment references (23,027 words) | 98.1% | 93.9% |
| The same meetings against AMI's original, coarser references (23,185 words) | 94.0% | 95.3% |
| Speaker confusion in the diarization error rate, AMI headset mix (forced-alignment references) | 0.1% to 1.2% in five meetings, 7.6% in one | 2.5% to 8.7% |
| Correct speaker count, AMI (12 recordings) | 10 | 7 |
| Diarization time for the 11.7 hours | 37 s (about 1,100 times real time) | 26.5 min (20 to 35 times real time; part of the run shared the GPU with Whisper) |

Word attribution runs Whisper Large v3 with word timestamps through the worker's own alignment and scores each
word against the reference speaker active at its time, under the best one-to-one speaker mapping. Nemotron is the
better or equal diarizer up to its 8 speakers and far faster; beyond 8 it merges voices, which is what the pyannote
fallback and recount are for. If you know a recording has more than 8 speakers, pass `numSpeakers`.

## HuggingFace Token (pyannote Only)

Transcription and Nemotron diarization use public weights and require **no HuggingFace token**.

When pyannote runs (see above), the worker resolves the HuggingFace token at runtime in order (never logging or
printing plaintext):

1. `HF_TOKEN` environment variable
2. `OMFP_WHISPER_HF_TOKEN_FILE` (mode-`0600` secret file, e.g. via Agenix on NixOS)
3. `rageveil show huggingface.co/doma@doma.dev/Big_Token_Doma` (configurable via `voice.hfTokenRageveilPath` or
   `OMFP_WHISPER_HF_RAGEVEIL_PATH`)
4. `huggingface_hub` / `~/.cache/huggingface/token`

A worker without a token still diarizes with Nemotron; only requests that need pyannote fail there, and the pool
tries its other GPU peers. Accept the pyannote model terms once on HuggingFace:

- `https://huggingface.co/pyannote/speaker-diarization-community-1`
- `https://huggingface.co/pyannote/segmentation-3.0`

## Setup on Apple Silicon MacBook (`septnesis`)

Give OMFP its own environment (Python 3.12 from the pinned Nix shell, package versions from
`requirements-macos-arm64.lock`) and point the `voice` part at it:

```bash
cd contrib/whisper-mlx
./install --dir ~/.local/share/omfp-voice
# Optional: keep Whisper warm on 127.0.0.1:7469 via macOS LaunchAgent
./install-service install
```

```ts
ctx.plugin(flavor, { voice: { whisperDir: "~/.local/share/omfp-voice" } });
```

An existing `~/whisper-mlx/.venv` with `mlx-whisper` and `pyannote-audio` is still discovered automatically, after
`whisperDir`. Without `mlx-audio` it diarizes with pyannote and reports that as a fallback. `./install
--reuse-existing` adds `mlx-audio` to it, which upgrades `mlx`, `transformers` and `huggingface-hub` for everything
else that uses that environment.

## Setup on Linux CUDA GPU Peers (`electabuzz`, `togepi`, …)

On NixOS or Linux GPU nodes, install Python 3.12 + `ffmpeg` + CUDA libraries and create `/opt/omfp-whisper-gpu/.venv`
(or `~/whisper-gpu/.venv`) using `requirements-cuda.txt` (it includes `transformers` 5.18 or later, the Nemotron
runtime on CUDA/ROCm):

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
cooldowns. Update GPU workers before the hosts that send them work: a worker from before Nemotron answers a
request for `nvidia/Nemotron-3-Diarization` with a diarization error, and the pool then tries its next peer.

## Agent Tool: `transcribe_audio`

Once opted in, every agent in every workspace (Pi, Claude, Codex, Antigravity) can call `transcribe_audio`. Speakers
are attributed by default, word by word:

```json
{
  "path": "recordings/standup.m4a",
  "format": "timestamped"
}
```

Pass `"diarize": false` for a plain transcript, `"numSpeakers"` when you know the count (the reliable way to get
more than 8 speakers right), and `"wordLevel": false` to label whole Whisper segments instead. Word timestamps
added 6% to 70% to Whisper's time in four timings (a third on average) and raised correctly attributed words on the
AMI meetings from 93.8% to 98.1%.
