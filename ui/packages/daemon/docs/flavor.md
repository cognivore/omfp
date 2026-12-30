# The default flavor (`@omfp/flavor`)

omfp's core is small: the chat (`omfp:header` over `omfp:chat`), opened files (`omfp:file`), the `:` line and a few
keys (`:`, `?`, `i`, `Esc`, `Ctrl-c`). Everything opinionated is the **default flavor**, one plugin the user's init file
loads; the starter `~/.config/omfp/init.ts` the daemon writes on its first run does:

```ts
import browser from "@omfp/browser";
import flavor from "@omfp/flavor";

export default (ctx) => {
  ctx.plugin(flavor);
  ctx.plugin(browser);
};
```

Without it the window is the core alone and says so ("No flavor loaded"). Loaded from the user's init file, its
layout, keys and look reach every window daemon-wide; its widgets, URI schemes and file readers reach every workspace.

## Parts and options

Each part is an option: `false` leaves it out, an object configures it, absent or `true` loads it with its defaults.

```ts
ctx.plugin(flavor, {
  web: { private: false, timeoutMs: 10_000 },
  github: { remotes: ["origin"], hosts: ["github.com", "ghe.example.com"] },
  readers: { pdf: false, sqlite: { rows: 50, timeoutMs: 5_000 } },
  widgets: { exclude: ["terminal"] },
  layout: { slots: { phoneBar: false } },
  keys: false,
});
```

| Part | What it declares | Options |
| --- | --- | --- |
| `longTasks` | Agents announce long tasks with a rough estimate, report their jobs' progress without being asked, revise the estimate as needed and notify when done. This guidance is contributed alongside custom agent context. | |
| `layout` | The default view (header over the `main` tabs with the chat, the `side` tabs with `omfp:canvas`) and the shell's slots: the threads column (`left: "omfp:threads"`), the mode line's view tabs (`modeLine: "omfp:views"`), the phone's area bar (`phoneBar: "omfp:areas"`), the chat's dial of your messages (`transcriptRail: "omfp:rail"`). | `view` (a layout, `false`: none), `title`, `slots` (per slot a reference or `false`) |
| `keys` | Vim-style moves (`j`/`k`, `g g`, `Ctrl-d`…), the `Space` leader and its groups, `] v`/`[ v`, `Alt-…` chords, readline keys in the composer: the "Flavor bindings" of omfp://keymap. | |
| `settings` | omfp's own look: `ui.skin: "crush"`, `ui.theme: "synth"` (the core's are `boring` and `graphite`); `threads.autoResume: true`: interrupted turns resume by themselves, and `threads.autoRetry: true`: so do turns a usage limit or a busy provider stopped (the core's are `false`, omfp://docs/settings); `threads.prewarm: 1`: one spare thread worker kept loaded (the core's is off). | |
| `fileViewers` | Read-only previews in opened text files: Markdown, CSV/TSV tables and JSON/JSONC/YAML trees. With `false` these files open as source, with editing and diffs unchanged. | |
| `widgets` | The ready widgets as `omfp:<name>` (omfp://docs/builtins): activity, background, browser, canvas, changes, debug, jobs, mcp, rail, terminal, todos, tree, web, workspace. | `exclude` (names) |
| `web` | `https://` and `http://` for agents' `read`: a page as Markdown (omfp://docs/uris). | `private`, `timeoutMs`, `maxBytes`, `maxRedirects`, `cacheSize`, `cacheTtlMs`, `userAgent`, `readability` |
| `git` | A Git provider for file search, base diffs against HEAD, and path completion, plus the `git.roots` workspace method for `omfp:changes`. | |
| `github` | `pr://` and `issue://` for agents' `read`, through the user's `gh`. | `gh`, `git`, `remotes`, `hosts`, `timeoutMs`, `listLimit` |
| `readers` | File readers for agents' `read` (omfp://docs/readers), each `false` or its options: `archive` (zip, tar, tar.gz, tar.zst), `sqlite` (read-only), `json` (JSON and JSON Lines through `jq`), `pdf` (text by page), `notebook` (`.ipynb`). | `archive`: `zip`, `tar` (extensions), `maxMemberBytes` (8 MiB), `timeoutMs` (30 s); `sqlite`: `extensions`, `rows` (100), `maxCellChars` (500), `timeoutMs` (10 s); `json`: `jq` (command), `json`, `jsonl` (extensions), `maxOutputBytes` (4 MiB), `timeoutMs` (30 s); `pdf`: `extensions`, `maxBytes` (64 MiB), `maxPages` (100), `timeoutMs` (60 s); `notebook`: `extensions`, `maxBytes` (32 MiB), `maxOutputChars` (2000) |
| `activity` | The log of what agents did through omfp (`omfp:activity`), as the workspace method `activity.list` (`workspace.call`). | `keep` (entries kept, 10000) |
| `predict` | The composer's word completion from the user's sent prompts, as the workspace methods `prompts.predict_word` and `prompts.predict_word_feedback`. | `learnChars` (characters learned per request, 64000) |
| `voice` | **Opt-in** (off by default): GPU-pooled Whisper Large v3 speech-to-text (`mlx-community/whisper-large-v3-mlx` on Apple Silicon MLX, `large-v3` on CUDA/ROCm GPU peers) and speaker diarization with NVIDIA Nemotron 3 Diarization (`nvidia/Nemotron-3-Diarization`, up to 8 speakers, no HuggingFace token; `pyannote/speaker-diarization-community-1` for more speakers). Pools load across OMFP buddy peers (`buddy.json`) and HTTP GPU workers (`voice-peers.json`, `OMFP_WHISPER_ENDPOINTS`). Adds the `transcribe_audio` workspace agent tool (usable by Pi, Claude, Codex, Antigravity) and optional composer mic dictation (`:dictate`). Set `voice: true` or `{ ... }` (e.g. `{ local: false }` on CPU-only Dune) to opt in. | `local` (`"auto"` \| `boolean`), `selfName`, `model` (`mlx-community/whisper-large-v3-mlx`), `diarizationModel` (`nvidia/Nemotron-3-Diarization`; a pyannote pipeline makes pyannote the diarizer), `hfTokenRageveilPath` (`huggingface.co/doma@doma.dev/Big_Token_Doma`), `endpoint` (`OMFP_WHISPER_ENDPOINT`), `buddyConfigPath` (`~/.config/omfp/buddy.json`), `peers`, `peersFile` (`~/.config/omfp/voice-peers.json`), `python`, `whisperDir` (`~/whisper-mlx`), `execution` (`"server"` \| `"subprocess"`), `idleUnloadSeconds` (600; `0` keeps models loaded), `maxAudioBytes` (256 MiB), `timeoutMs` (10 min), `chunkBytes` (1.5 MiB), `composer` (`true`), `tool` (`true`) |
| `browser` | Built-in Vimperator-style multi-buffer browser (`omfp:browser` and `browser` view) with daemon-wide SQLite buffer & bookmark persistence, full-text `buf` Command-K search across every view, `:buffers`/`:bnew`/`:bd`, `Space B`, isolated Page Assist (`omfp.browser.pageAssist`), and pluggable `omfp.browserAugmenter` support. | `homeUrl` (initial URL, default `https://github.com`), `view` (layout or `false`), `title` (`"Browser"`) |

Your own declarations after `ctx.plugin(flavor)` win: `ctx.settings({ ui: { theme: "nord" } })`, `ctx.keys.bind(…)` of
the same keys, `ctx.views.define("default", …)`, `ctx.shell.slot("left", "./widgets/my-column")`. A workspace's init
file wins over the user's for its views, slots and widgets. The widgets the user's init file declares also reach
windows without a workspace (the `index` topic's `widgets`): the default view's `omfp:canvas` shows before a thread
is chosen. So does a slot it fills with a module path (`ctx.shell.slot("left", "./my-column.tsx")`), as the user's
widget `shell.left`.

Each part is also a plugin of its own, for a fork that picks some: `layoutPlugin`, `keysPlugin`, `settingsPlugin`,
`widgetsPlugin`, `fileViewersPlugin`, `webPlugin`, `gitPlugin`, `githubPlugin`, `readersPlugin`, `activityPlugin`, `predictPlugin`, `voicePlugin`, `voiceUserPlugin`, `voiceToolPlugin`, `browserPlugin` and
`longTasksPlugin` (`ctx.plugin(webPlugin, { private: false })`). `web`, `github`, `readers`, `activity`, `predict`, `voiceToolPlugin` and
`longTasks` load in workspace hosts only (`inject: ["omfp"]`), `voiceUserPlugin` in the user's own host only (`inject: ["auth"]`); `activity`, `predict` and `voiceUserPlugin`
keep their data in their `ctx.dataDir` (`<data>/workspaces/<id>/plugins/flavor-activity|flavor-predict/` and `<data>/plugins/flavor-voice-user/`). The exports `BINDINGS`,
`DEFAULT_LAYOUT`, `SLOTS`, `UI` and `WIDGETS` are the parts' data.

The `layout` part provides the `omfp:views` and `omfp:areas` widget modules for their active slots, independently
of `widgets`. A slot set to `false` draws nothing. An init that uses one of these references without the flavor
can load `layoutPlugin` or declare its own widget under that name. The core still provides the threads column.

Whisper voice recognition is **opt-in** and runs strictly on GPU nodes (Apple Silicon MLX MacBooks and CUDA/ROCm
GPU peers) — never piggybacking undocumented Codex or Claude voice endpoints and never running CPU-only inference. To
opt in from `~/.config/omfp/init.ts`:

```ts
// GPU host (MacBook MLX or CUDA/ROCm node): uses local GPU and pools with peers from buddy.json / voice-peers.json
ctx.plugin(flavor, { voice: true });

// CPU-only server (e.g. Dune): never runs locally; delegates and pools load across peered GPU nodes
ctx.plugin(flavor, { voice: { local: false } });
```

OMFP automatically discovers peered GPU daemons from `~/.config/omfp/buddy.json` and extra HTTP GPU workers from
`~/.config/omfp/voice-peers.json` or `OMFP_WHISPER_ENDPOINTS`, load-balancing concurrent requests by live GPU load and
routing `diarize: true` toward `diarizationReady` GPUs. A GPU worker is ready to diarize once it has a Nemotron 3
Diarization runtime (`mlx-audio` on Apple Silicon, `transformers` with torch on CUDA/ROCm); `voice.status` names the
engine in `diarizationRuntime`. pyannote takes over when `numSpeakers` exceeds 8, when no Nemotron runtime is
installed, or when its recount of a crowded recording finds more than 8 speakers; only then is the HuggingFace token
read (from `HF_TOKEN`, `OMFP_WHISPER_HF_TOKEN_FILE`, `rageveil show huggingface.co/doma@doma.dev/Big_Token_Doma`, or
the HuggingFace cache). The local GPU server loads models on demand and unloads them after `idleUnloadSeconds` without
a request, so an idle host holds no GPU or unified memory for voice. When opted in, the composer offers a mic button
and `:dictate` command that transcribes speech into the current draft at its caret, and every workspace agent gets the
`transcribe_audio` tool, which attributes transcripts to speakers by default. While you dictate, in a chat or a new one,
a line above the message shows how loud you are and for how long: `✓`, `Space` or `Enter` transcribes, `×` or `Escape`
cancels.

## Changing a flavor widget

`:widget copy omfp:<name> [<new name>]` (`widgets.copy`) copies the widget's folder into
`<workspace>/.omfp/widgets/<name>/` (or `<new name>/` if given). The copy is live until the next init reload.
To keep it, declare its entry point relative to `.omfp/init.ts`, for example
`ctx.widgets.define("todos", "./widgets/todos/index.ts")`. Using the same name replaces the flavor's widget
in that workspace. The flavor's widgets are written like any agent widget (omfp://docs/widgets), so the copy runs as is.
