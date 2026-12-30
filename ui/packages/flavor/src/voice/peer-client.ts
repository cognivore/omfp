/**
 * OMFP peer discovery (`buddy.json`, `voice-peers.json`, `OMFP_WHISPER_ENDPOINTS`) and WebSocket `user.call`
 * RPC client for pooled multi-GPU voice transcription (DMN-2122..DMN-2124).
 *
 * Uses chunked async jobs (`voice.job_start` -> `voice.job_chunk` -> `voice.job_poll` / `voice.job_cancel`) so every
 * individual WebSocket frame stays well beneath OMFP's `MAX_FRAME_BYTES` and every individual `user.call` finishes
 * well beneath the user host's 10-second RPC deadline, even for long recordings or cold model loads.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { type BackendTranscribeRequest, expandHomePath, parseTranscribeResult, VoiceBackendError } from "./backend.ts";
import {
  DEFAULT_VOICE_CHUNK_BYTES,
  DEFAULT_VOICE_TIMEOUT_MS,
  MAX_JOB_POLL_WAIT_MS,
  type TranscribeResult,
  type VoiceJobSnapshot,
  type VoicePeerConfig,
  type VoiceStatus,
} from "./types.ts";

const CONNECT_TIMEOUT_MS = 2_500;
const STATUS_RPC_TIMEOUT_MS = 3_500;
const CHUNK_RPC_TIMEOUT_MS = 8_000;
const POLL_RPC_TIMEOUT_MS = 8_500;
const POLL_WAIT_MS = Math.min(3_500, MAX_JOB_POLL_WAIT_MS);
const IDLE_CLOSE_MS = 60_000;

interface CachedFile<T> {
  readonly path: string;
  readonly mtimeMs: number;
  readonly value: T;
}

export interface LoadedBuddyConfig {
  readonly selfName?: string;
  readonly peers: readonly VoicePeerConfig[];
}

const buddyCache = new Map<string, CachedFile<LoadedBuddyConfig>>();
const peersFileCache = new Map<string, CachedFile<readonly VoicePeerConfig[]>>();

/** Returns all unique trimmed candidate URLs for a peer (`url` followed by `urls`). */
export function peerCandidateUrls(peer: Pick<VoicePeerConfig, "url" | "urls">): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [peer.url, ...(Array.isArray(peer.urls) ? peer.urls : [])]) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim().replace(/\/+$/, "");
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizePeerEntry(raw: unknown, defaultKind: "omfp" | "http"): VoicePeerConfig | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) return undefined;
  const kind = obj.kind === "omfp" || obj.kind === "http" ? obj.kind : defaultKind;
  const url = typeof obj.url === "string" && obj.url.trim() !== "" ? obj.url.trim() : undefined;
  const urls = Array.isArray(obj.urls)
    ? obj.urls.filter((u): u is string => typeof u === "string" && u.trim() !== "").map((u) => u.trim())
    : undefined;
  if (!url && (!urls || urls.length === 0)) return undefined;
  const tokenFile = typeof obj.tokenFile === "string" && obj.tokenFile.trim() !== "" ? obj.tokenFile.trim() : undefined;
  const apiKey = typeof obj.apiKey === "string" && obj.apiKey.trim() !== "" ? obj.apiKey.trim() : undefined;
  const weight =
    typeof obj.weight === "number" && Number.isFinite(obj.weight) && obj.weight > 0 ? obj.weight : undefined;
  return {
    name,
    kind,
    ...(url !== undefined ? { url } : {}),
    ...(urls !== undefined && urls.length > 0 ? { urls } : {}),
    ...(tokenFile !== undefined ? { tokenFile } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(weight !== undefined ? { weight } : {}),
  };
}

/** Loads same-owner OMFP peers from `buddy.json`, hot-reloading whenever the file mtime changes. */
export function loadBuddyPeers(buddyConfigPath?: string | false, home: string = homedir()): LoadedBuddyConfig {
  if (buddyConfigPath === false) return { peers: [] };
  const filePath = buddyConfigPath
    ? expandHomePath(buddyConfigPath, home)
    : join(home, ".config", "omfp", "buddy.json");
  try {
    const st = statSync(filePath);
    const cached = buddyCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.value;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      self?: { name?: unknown };
      peers?: unknown[];
    };
    const selfName =
      typeof raw?.self?.name === "string" && raw.self.name.trim() !== "" ? raw.self.name.trim() : undefined;
    const peers: VoicePeerConfig[] = [];
    if (Array.isArray(raw?.peers)) {
      for (const entry of raw.peers) {
        const normalized = normalizePeerEntry(entry, "omfp");
        if (normalized && (normalized.tokenFile || normalized.apiKey)) {
          peers.push(normalized);
        }
      }
    }
    const value: LoadedBuddyConfig = {
      ...(selfName !== undefined ? { selfName } : {}),
      peers,
    };
    buddyCache.set(filePath, { path: filePath, mtimeMs: st.mtimeMs, value });
    return value;
  } catch {
    return { peers: [] };
  }
}

/** Loads extra GPU voice peers from `voice-peers.json` (hot-reloaded by mtime). */
export function loadVoicePeersFile(peersFile?: string | false, home: string = homedir()): readonly VoicePeerConfig[] {
  if (peersFile === false) return [];
  const filePath = peersFile ? expandHomePath(peersFile, home) : join(home, ".config", "omfp", "voice-peers.json");
  try {
    const st = statSync(filePath);
    const cached = peersFileCache.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs) return cached.value;
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : typeof raw === "object" && raw !== null && Array.isArray((raw as { peers?: unknown[] }).peers)
        ? (raw as { peers: unknown[] }).peers
        : [];
    const peers: VoicePeerConfig[] = [];
    for (const entry of list) {
      const normalized = normalizePeerEntry(entry, "http");
      if (normalized) peers.push(normalized);
    }
    peersFileCache.set(filePath, { path: filePath, mtimeMs: st.mtimeMs, value: peers });
    return peers;
  } catch {
    return [];
  }
}

/** Parses `OMFP_WHISPER_ENDPOINTS` (`name=http://...,http://...`) into HTTP GPU peer definitions. */
export function parseEnvVoiceEndpoints(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly VoicePeerConfig[] {
  const raw = env.OMFP_WHISPER_ENDPOINTS?.trim();
  if (!raw) return [];
  const apiKey = env.OMFP_WHISPER_API_KEY?.trim();
  const tokenFile = env.OMFP_WHISPER_TOKEN_FILE?.trim();
  const peers: VoicePeerConfig[] = [];
  let index = 0;
  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    index++;
    const eq = trimmed.indexOf("=");
    let name: string;
    let url: string;
    if (eq > 0 && !trimmed.slice(0, eq).includes("://")) {
      name = trimmed.slice(0, eq).trim();
      url = trimmed.slice(eq + 1).trim();
    } else {
      url = trimmed;
      try {
        const parsed = new URL(url);
        name = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
      } catch {
        name = `gpu-${index}`;
      }
    }
    if (!name || !url) continue;
    peers.push({
      name,
      kind: "http",
      url: url.replace(/\/+$/, ""),
      ...(apiKey ? { apiKey } : {}),
      ...(tokenFile ? { tokenFile } : {}),
    });
  }
  return peers;
}

function peerWsUrl(base: string): string {
  const u = new URL(base.includes("://") ? base : `http://${base}`);
  const scheme = u.protocol === "https:" || u.protocol === "wss:" ? "wss:" : "ws:";
  return `${scheme}//${u.host}/api/ws`;
}

function readPeerToken(peer: VoicePeerConfig, home: string): string {
  if (peer.tokenFile) {
    const file = expandHomePath(peer.tokenFile, home);
    try {
      const value = readFileSync(file, "utf8").trim();
      if (value) return value;
    } catch {
      throw new VoiceBackendError("unauthorized", `${peer.name}: cannot read peer token file at ${file}`);
    }
  }
  const inline = peer.apiKey?.trim();
  if (inline) return inline;
  throw new VoiceBackendError("unauthorized", `${peer.name}: missing tokenFile or apiKey for OMFP peer`);
}

function mapPeerRpcError(peerName: string, code: string, message: string): VoiceBackendError {
  if (code === "bad_request") return new VoiceBackendError("bad_request", `${peerName}: ${message}`);
  if (
    code === "unauthorized" ||
    code === "missing_hf_token" ||
    code === "hf_auth_rejected" ||
    /huggingface|hf_token|rageveil/i.test(message)
  ) {
    return new VoiceBackendError("unauthorized", `${peerName}: ${message}`);
  }
  if (code === "not_found" || code === "unavailable" || /not found|unavailable|unreachable/i.test(message)) {
    return new VoiceBackendError("unavailable", `${peerName}: ${message}`);
  }
  return new VoiceBackendError("internal", `${peerName}: ${message}`);
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

/**
 * Reusable authenticated WebSocket client to one OMFP peer daemon's `user.call` API.
 * Automatically tries candidate URLs (`url` + `urls`), drops cleanly when idle, and reconnects on demand.
 */
export class OmfpPeerRpcClient {
  private socket: WebSocket | undefined;
  private activeUrl: string | undefined;
  private connecting: Promise<void> | undefined;
  private pending = new Map<string, PendingRpc>();
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(
    private peer: VoicePeerConfig,
    private readonly home: string = homedir(),
  ) {}

  get name(): string {
    return this.peer.name;
  }

  get currentUrl(): string | undefined {
    return this.activeUrl ?? peerCandidateUrls(this.peer)[0];
  }

  /** Updates peer coordinates in place if `buddy.json` changed; drops the open socket if URLs/token changed. */
  updateConfig(next: VoicePeerConfig): void {
    const prevUrls = peerCandidateUrls(this.peer).join(",");
    const nextUrls = peerCandidateUrls(next).join(",");
    const changed = prevUrls !== nextUrls || this.peer.tokenFile !== next.tokenFile || this.peer.apiKey !== next.apiKey;
    this.peer = next;
    if (changed) {
      this.closeSocket(new VoiceBackendError("unavailable", `${this.peer.name}: peer configuration updated`));
    }
  }

  private bumpIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    if (!this.socket || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.pending.size === 0) {
        this.closeSocket();
      }
    }, IDLE_CLOSE_MS);
  }

  private closeSocket(reason?: Error): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    const sock = this.socket;
    this.socket = undefined;
    if (sock) {
      try {
        sock.close();
      } catch {
        // Ignore already-closed sockets.
      }
    }
    if (this.pending.size > 0) {
      const err = reason ?? new VoiceBackendError("unavailable", `${this.peer.name}: peer connection closed`);
      for (const [, waiter] of this.pending) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
      this.pending.clear();
    }
  }

  private async ensureConnected(signal?: AbortSignal): Promise<void> {
    if (this.disposed) {
      throw new VoiceBackendError("unavailable", `${this.peer.name}: peer client disposed`);
    }
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connecting) {
      return this.connecting;
    }
    this.connecting = this.connectAny(signal).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async connectAny(signal?: AbortSignal): Promise<void> {
    const urls = peerCandidateUrls(this.peer);
    if (urls.length === 0) {
      throw new VoiceBackendError("unavailable", `${this.peer.name}: no URL configured`);
    }
    const token = readPeerToken(this.peer, this.home);
    let lastErr: Error = new VoiceBackendError("unavailable", `${this.peer.name}: unreachable`);
    for (const baseUrl of urls) {
      if (signal?.aborted) {
        throw new VoiceBackendError("internal", "Transcription cancelled.");
      }
      try {
        await this.connectOne(baseUrl, token, signal);
        return;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (err instanceof VoiceBackendError && err.code === "unauthorized") {
          throw err;
        }
      }
    }
    throw lastErr instanceof VoiceBackendError
      ? lastErr
      : new VoiceBackendError("unavailable", `${this.peer.name}: ${lastErr.message}`);
  }

  private connectOne(baseUrl: string, token: string, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const wsUrl = peerWsUrl(baseUrl);
      let settled = false;
      let socket: WebSocket;
      try {
        socket = new WebSocket(wsUrl);
      } catch (err) {
        reject(new VoiceBackendError("unavailable", `${this.peer.name}: ${err instanceof Error ? err.message : err}`));
        return;
      }

      const cleanupAbort = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const fail = (err: VoiceBackendError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupAbort();
        try {
          socket.close();
        } catch {
          // Ignore close error.
        }
        reject(err);
      };

      const onAbort = () => fail(new VoiceBackendError("internal", "Transcription cancelled."));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        fail(new VoiceBackendError("unavailable", `${this.peer.name}: timed out connecting to ${baseUrl}`));
      }, CONNECT_TIMEOUT_MS);

      socket.addEventListener("open", () => {
        if (settled || this.disposed) return;
        try {
          socket.send(
            JSON.stringify({
              type: "request",
              id: "hello",
              method: "system.hello",
              params: { token, protocol: 1, client: "omfp/voice-pool" },
            }),
          );
        } catch (err) {
          fail(new VoiceBackendError("unavailable", `${this.peer.name}: ${err instanceof Error ? err.message : err}`));
        }
      });

      socket.addEventListener("message", (event) => {
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (frame.type !== "response" || typeof frame.id !== "string") return;

        if (!settled && frame.id === "hello") {
          clearTimeout(timer);
          cleanupAbort();
          settled = true;
          if (frame.ok !== true) {
            const errBody =
              typeof frame.error === "object" && frame.error !== null
                ? (frame.error as { code?: unknown; message?: unknown })
                : undefined;
            const code = typeof errBody?.code === "string" ? errBody.code : "unauthorized";
            const msg = typeof errBody?.message === "string" ? errBody.message : "system.hello rejected";
            try {
              socket.close();
            } catch {
              // Ignore.
            }
            reject(mapPeerRpcError(this.peer.name, code, msg));
            return;
          }
          this.socket = socket;
          this.activeUrl = baseUrl;
          this.bumpIdleTimer();
          resolve();
          return;
        }

        const waiter = this.pending.get(frame.id);
        if (!waiter) return;
        this.pending.delete(frame.id);
        clearTimeout(waiter.timer);
        this.bumpIdleTimer();
        if (frame.ok === true) {
          waiter.resolve(frame.result);
        } else {
          const errBody =
            typeof frame.error === "object" && frame.error !== null
              ? (frame.error as { code?: unknown; message?: unknown })
              : undefined;
          const code = typeof errBody?.code === "string" ? errBody.code : "internal";
          const msg = typeof errBody?.message === "string" ? errBody.message : "peer RPC failed";
          waiter.reject(mapPeerRpcError(this.peer.name, code, msg));
        }
      });

      socket.addEventListener("error", () => {
        if (!settled) {
          fail(new VoiceBackendError("unavailable", `${this.peer.name}: WebSocket error on ${baseUrl}`));
        }
      });

      socket.addEventListener("close", () => {
        if (!settled) {
          fail(new VoiceBackendError("unavailable", `${this.peer.name}: WebSocket closed on ${baseUrl}`));
          return;
        }
        if (this.socket === socket) {
          this.closeSocket();
        }
      });
    });
  }

  /** Invokes a `user.call` method on the connected OMFP peer. */
  async callUser<T>(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    await this.ensureConnected(signal);
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new VoiceBackendError("unavailable", `${this.peer.name}: peer WebSocket is not open`);
    }
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }

    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const cleanupAbort = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        this.bumpIdleTimer();
        reject(new VoiceBackendError("internal", "Transcription cancelled."));
      };

      if (signal) {
        if (signal.aborted) {
          reject(new VoiceBackendError("internal", "Transcription cancelled."));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanupAbort();
        this.bumpIdleTimer();
        reject(new VoiceBackendError("unavailable", `${this.peer.name}: timed out calling ${method}`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => {
          cleanupAbort();
          resolve(value as T);
        },
        reject: (err) => {
          cleanupAbort();
          reject(err);
        },
        timer,
      });

      try {
        socket.send(
          JSON.stringify({
            type: "request",
            id,
            method: "user.call",
            params: { method, params },
          }),
        );
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort();
        this.closeSocket();
        reject(
          new VoiceBackendError(
            "unavailable",
            `${this.peer.name}: failed to send ${method}: ${err instanceof Error ? err.message : err}`,
          ),
        );
      }
    });
  }

  /** Queries ONLY the peer's own local GPU status (`localOnly: true` prevents loops). */
  async voiceStatus(signal?: AbortSignal): Promise<VoiceStatus> {
    return this.callUser<VoiceStatus>("voice.status", { localOnly: true }, STATUS_RPC_TIMEOUT_MS, signal);
  }

  /**
   * Streams audio (inline for small clips, chunked for large files) to the peer's `voice.job_*` endpoints
   * with `localOnly: true` and long-polls until completion, keeping every RPC below OMFP's 10s user-host deadline.
   */
  async transcribeChunked(
    request: BackendTranscribeRequest,
    options: {
      readonly chunkBytes?: number;
      readonly timeoutMs?: number;
      readonly onProgress?: (note: string) => void;
    } = {},
    signal?: AbortSignal,
  ): Promise<TranscribeResult> {
    const chunkBytes = Math.max(64 * 1024, options.chunkBytes ?? DEFAULT_VOICE_CHUNK_BYTES);
    const timeoutMs = options.timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    let rawBytes: Buffer;
    let filename = request.filename;
    if (request.filePath !== undefined) {
      rawBytes = readFileSync(request.filePath);
      filename ??= basename(request.filePath);
    } else if (request.audioBase64 !== undefined) {
      rawBytes = Buffer.from(request.audioBase64, "base64");
    } else {
      throw new VoiceBackendError("bad_request", "Provide either an audio file path or base64 audio data.");
    }

    const common: Record<string, unknown> = {
      diarize: request.diarize ?? false,
      wordLevel: request.wordLevel ?? false,
      format: request.format ?? "text",
      task: request.task ?? "transcribe",
      localOnly: true,
    };
    if (request.mimeType) common.mimeType = request.mimeType;
    if (filename) common.filename = filename;
    if (request.numSpeakers !== undefined) common.numSpeakers = request.numSpeakers;
    if (request.language !== undefined) common.language = request.language;
    if (request.model !== undefined) common.model = request.model;

    let snapshot: VoiceJobSnapshot;
    if (rawBytes.length <= chunkBytes) {
      snapshot = await this.callUser<VoiceJobSnapshot>(
        "voice.job_start",
        {
          ...common,
          audioBase64: rawBytes.toString("base64"),
        },
        CHUNK_RPC_TIMEOUT_MS,
        signal,
      );
    } else {
      snapshot = await this.callUser<VoiceJobSnapshot>(
        "voice.job_start",
        {
          ...common,
          chunked: true,
          totalBytes: rawBytes.length,
        },
        CHUNK_RPC_TIMEOUT_MS,
        signal,
      );
      const jobId = snapshot.jobId;
      let seq = 0;
      try {
        for (let offset = 0; offset < rawBytes.length; offset += chunkBytes) {
          if (signal?.aborted) {
            void this.callUser("voice.job_cancel", { jobId }, 2_000).catch(() => {});
            throw new VoiceBackendError("internal", "Transcription cancelled.");
          }
          const end = Math.min(rawBytes.length, offset + chunkBytes);
          const slice = rawBytes.subarray(offset, end);
          const eof = end >= rawBytes.length;
          snapshot = await this.callUser<VoiceJobSnapshot>(
            "voice.job_chunk",
            {
              jobId,
              seq,
              dataBase64: slice.toString("base64"),
              eof,
            },
            CHUNK_RPC_TIMEOUT_MS,
            signal,
          );
          seq++;
        }
      } catch (err) {
        void this.callUser("voice.job_cancel", { jobId }, 2_000).catch(() => {});
        throw err;
      }
    }

    const jobId = snapshot.jobId;
    while (snapshot.state === "uploading" || snapshot.state === "queued" || snapshot.state === "running") {
      if (signal?.aborted) {
        void this.callUser("voice.job_cancel", { jobId }, 2_000).catch(() => {});
        throw new VoiceBackendError("internal", "Transcription cancelled.");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        void this.callUser("voice.job_cancel", { jobId }, 2_000).catch(() => {});
        throw new VoiceBackendError("unavailable", `${this.peer.name}: transcription timed out after ${timeoutMs}ms`);
      }
      if (snapshot.progress) options.onProgress?.(snapshot.progress);
      snapshot = await this.callUser<VoiceJobSnapshot>(
        "voice.job_poll",
        {
          jobId,
          waitMs: Math.min(POLL_WAIT_MS, remaining),
        },
        POLL_RPC_TIMEOUT_MS,
        signal,
      );
    }

    if (snapshot.state === "cancelled") {
      throw new VoiceBackendError("internal", "Transcription cancelled.");
    }
    if (snapshot.state === "failed") {
      const errCode = snapshot.error?.code ?? "internal";
      const errMsg = snapshot.error?.message ?? "peer transcription failed";
      throw mapPeerRpcError(this.peer.name, errCode, errMsg);
    }
    if (!snapshot.result) {
      throw new VoiceBackendError("internal", `${this.peer.name}: job succeeded without a transcript result`);
    }
    const result = parseTranscribeResult(snapshot.result);
    if (result.worker !== undefined) return result;
    return {
      ...result,
      worker: {
        name: this.peer.name,
        transport: "omfp-peer",
        backend: snapshot.worker?.backend ?? "remote",
        ...(snapshot.worker?.gpuName ? { gpuName: snapshot.worker.gpuName } : {}),
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    this.closeSocket();
  }
}
