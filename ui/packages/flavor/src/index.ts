/**
 * `@omfp/flavor`: omfp's default flavor, everything opinionated over the minimal core, as one cordis plugin the starter
 * `init.ts` loads:
 *
 * ```ts
 * import flavor from "@omfp/flavor";
 * export default (ctx) => {
 *   ctx.plugin(flavor, { web: { private: false } });
 * };
 * ```
 *
 * Its parts, each an option (`false` leaves it out, an object configures it) and each exported as its own plugin for a
 * fork to pick from:
 *
 * - `layout` (`layout.ts`): the default view and the shell's slots (threads column, view tabs, phone bar);
 * - `keys` (`keys.ts`): vim-style moves, the `Space` leader, the composer's readline keys;
 * - `settings` (`settings.ts`): omfp's own look, Crush and Synth;
 * - `widgets` (`widgets.ts`): the ready widgets (terminal, jobs, todos, changes, …), as `omfp:<name>`;
 * - `fileViewers` (`file-viewers/`): previews of Markdown, CSV/TSV, JSON/JSONC and YAML in opened files;
 * - `web` (`web.ts`): `https://` and `http://` pages for agents' `read`, as Markdown;
 * - `git` (`git.ts`): the Git provider and the changes widget's root discovery;
 * - `github` (`github.ts`): `pr://` and `issue://` through `gh`;
 * - `readers` (`readers/`): file readers for agents' `read` — archives, SQLite, JSON through jq, PDF text,
 *   notebooks — each `false` or its options;
 * - `activity` (`activity.ts`): each workspace's log of what its agents did through omfp (`activity.list`, shown by
 *   `omfp:activity`), `{ keep }` entries in the plugin's data folder;
 * - `longTasks` (`long-tasks.ts`): what the workspace's agents are told about reporting long tasks (AGT-510);
 * - `predict` (`predict.ts`): the composer's word completion (`prompts.predict_word`), learned from the prompts the
 *   user sent;
 * - `voice` (`voice/`): **opt-in** (off by default) GPU-pooled Whisper speech-to-text
 *   (`mlx-community/whisper-large-v3-mlx`) and Nemotron 3 speaker diarization, providing the `transcribe_audio`
 *   workspace agent tool and optional composer dictation mic (`voice: true` or `{ ... }`);
 * - `browser` (`browser/`): built-in Vimperator-style multi-buffer browser (`omfp:browser`).
 *
 * Load it from the user's init file: the layout, keys and look then reach every window daemon-wide, and the URI
 * schemes, the file readers, the activity log, long-task guidance, word completion and (when opted in) the
 * `transcribe_audio` tool reach every workspace (they load in workspace hosts only, `inject: ["omfp"]`); opt-in voice
 * dictation runs daemon-wide in the user host (`inject: ["auth"]`).
 */

import type { Context } from "@omfp/daemon/workspace";
import { type ActivityOptions, activity } from "./activity.ts";
import { type BrowserOptions, browserPlugin } from "./browser/index.ts";
import { fileViewersPlugin } from "./file-viewers/index.ts";
import { gitPlugin } from "./git.ts";
import { type GithubOptions, github } from "./github.ts";
import { keys } from "./keys.ts";
import { type LayoutOptions, layout } from "./layout.ts";
import { longTasksPlugin } from "./long-tasks.ts";
import { type PredictOptions, predict } from "./predict.ts";
import {
  type ArchiveOptions,
  type JsonOptions,
  type NotebookOptions,
  type PdfOptions,
  type ReadersOptions,
  readers,
  type SqliteOptions,
} from "./readers/index.ts";
import { settings } from "./settings.ts";
import { type VoiceOptions, voicePlugin } from "./voice/index.ts";
import { type WebOptions, web } from "./web.ts";
import { type WidgetsOptions, widgets } from "./widgets.ts";

export {
  type BrowserBookmark,
  type BrowserBuffer,
  type BrowserBuffersSnapshot,
  type BrowserCacheStats,
  type BrowserOptions,
  BrowserStore,
  browserPlugin,
  DEFAULT_BROWSER_HOME_URL,
  DEFAULT_BROWSER_LAYOUT,
  sanitizeBrowserUrl,
} from "./browser/index.ts";
export { fileViewersPlugin } from "./file-viewers/index.ts";
export { gitPlugin } from "./git.ts";
export { BINDINGS, type FlavorBinding } from "./keys.ts";
export { DEFAULT_LAYOUT, type LayoutOptions, SLOTS, type SlotName } from "./layout.ts";
export { longTasksPlugin } from "./long-tasks.ts";
export { THREADS, UI } from "./settings.ts";
export {
  DEFAULT_DIARIZATION_MODEL,
  DEFAULT_HF_TOKEN_RAGEVEIL_PATH,
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_VOICE_CHUNK_BYTES,
  DEFAULT_VOICE_TIMEOUT_MS,
  DEFAULT_WHISPER_MODEL,
  FALLBACK_DIARIZATION_MODEL,
  MAX_JOB_POLL_WAIT_MS,
  NEMOTRON_MAX_SPEAKERS,
  OmfpPeerRpcClient,
  TRANSCRIBE_TOOL_NAME,
  type TranscribeResult,
  type TranscribeSegment,
  type TranscribeToolArgs,
  VoiceBackendError,
  type VoiceDiarizationFallback,
  type VoiceEndpoint,
  type VoiceFormat,
  type VoiceGpuBackend,
  type VoiceGpuInfo,
  type VoiceJobCancelParams,
  type VoiceJobChunkParams,
  type VoiceJobPollParams,
  type VoiceJobSnapshot,
  type VoiceJobStartParams,
  type VoiceJobState,
  type VoiceOptions,
  type VoicePeerConfig,
  VoicePeerPool,
  type VoicePeerStatus,
  type VoiceStatus,
  type VoiceTask,
  type VoiceTranscribeParams,
  type VoiceWorkerAttribution,
  voicePlugin,
  voiceToolPlugin,
  voiceUserPlugin,
  WhisperMlxBackend,
} from "./voice/index.ts";
export type { ActivityEntry, ActivityPage, ListActivityParams } from "./widgets/activity/types.ts";
export { WIDGETS, type WidgetsOptions, widgetEntry } from "./widgets.ts";
export type {
  ActivityOptions,
  ArchiveOptions,
  GithubOptions,
  JsonOptions,
  NotebookOptions,
  PdfOptions,
  PredictOptions,
  ReadersOptions,
  SqliteOptions,
  WebOptions,
};

/** The flavor's options: one per part; `false` leaves a default-on part out, `voice` is opt-in (off by default). */
export interface FlavorOptions {
  layout?: boolean | LayoutOptions;
  keys?: boolean;
  settings?: boolean;
  widgets?: boolean | WidgetsOptions;
  fileViewers?: boolean;
  web?: boolean | WebOptions;
  git?: boolean;
  github?: boolean | GithubOptions;
  readers?: boolean | ReadersOptions;
  activity?: boolean | ActivityOptions;
  longTasks?: boolean;
  predict?: boolean | PredictOptions;
  /** Opt-in local MacBook Whisper MLX speech-to-text & speaker diarization (off unless `true` or an options object). */
  voice?: boolean | VoiceOptions;
  browser?: boolean | BrowserOptions;
}

/** A default-on part's options: `undefined` and `true` use defaults, an object configures it, `false` leaves it out. */
function optionsOf<T extends object>(value: boolean | T | undefined): T | undefined {
  if (value === false) return undefined;
  return value === true || value === undefined ? ({} as T) : value;
}

/** An opt-in part's options: `undefined` and `false` leave it out, `true` uses defaults, an object configures it. */
function optInOptionsOf<T extends object>(value: boolean | T | undefined): T | undefined {
  if (value === undefined || value === false) return undefined;
  return value === true ? ({} as T) : value;
}

/** The layout part. */
export const layoutPlugin = { name: "flavor-layout", apply: layout };
/** The keys part. */
export const keysPlugin = { name: "flavor-keys", apply: keys };
/** The settings part. */
export const settingsPlugin = { name: "flavor-settings", apply: settings };
/** The widgets part. */
export const widgetsPlugin = { name: "flavor-widgets", apply: widgets };
/** The `https://` and `http://` part; workspace hosts only. */
export const webPlugin = { name: "flavor-web", inject: ["omfp"], apply: web };
/** The `pr://` and `issue://` part; workspace hosts only. */
export const githubPlugin = { name: "flavor-github", inject: ["omfp"], apply: github };
/** The file readers part (archives, SQLite, JSON, PDF, notebooks); workspace hosts only. */
export const readersPlugin = { name: "flavor-readers", inject: ["omfp"], apply: readers };
/** The activity log part; workspace hosts only. */
export const activityPlugin = { name: "flavor-activity", inject: ["omfp"], apply: activity };
/** The word completion part; workspace hosts only. */
export const predictPlugin = { name: "flavor-predict", inject: ["omfp"], apply: predict };

function apply(ctx: Context, options: FlavorOptions = {}): void {
  const layoutOptions = optionsOf(options.layout);
  if (layoutOptions !== undefined) ctx.plugin(layoutPlugin, layoutOptions);
  if (options.keys !== false) ctx.plugin(keysPlugin);
  if (options.settings !== false) ctx.plugin(settingsPlugin);
  const widgetsOptions = optionsOf(options.widgets);
  if (widgetsOptions !== undefined) ctx.plugin(widgetsPlugin, widgetsOptions);
  if (options.fileViewers !== false) ctx.plugin(fileViewersPlugin);
  const webOptions = optionsOf(options.web);
  if (webOptions !== undefined) ctx.plugin(webPlugin, webOptions);
  if (options.git !== false) ctx.plugin(gitPlugin);
  const githubOptions = optionsOf(options.github);
  if (githubOptions !== undefined) ctx.plugin(githubPlugin, githubOptions);
  const readersOptions = optionsOf(options.readers);
  if (readersOptions !== undefined) ctx.plugin(readersPlugin, readersOptions);
  const activityOptions = optionsOf(options.activity);
  if (activityOptions !== undefined) ctx.plugin(activityPlugin, activityOptions);
  if (options.longTasks !== false) ctx.plugin(longTasksPlugin);
  const predictOptions = optionsOf(options.predict);
  if (predictOptions !== undefined) ctx.plugin(predictPlugin, predictOptions);
  const voiceOptions = optInOptionsOf(options.voice);
  if (voiceOptions !== undefined) ctx.plugin(voicePlugin, voiceOptions);
  const browserOptions = optionsOf(options.browser);
  if (browserOptions !== undefined) ctx.plugin(browserPlugin, browserOptions);
}

/** The flavor: `ctx.plugin(flavor, options)`. */
export default { name: "flavor", apply };
