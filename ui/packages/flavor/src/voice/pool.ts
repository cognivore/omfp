/**
 * Pooled multi-GPU Whisper scheduler across local GPU, OMFP buddy peers (`buddy.json`), and HTTP GPU workers
 * (`voice-peers.json`, `OMFP_WHISPER_ENDPOINTS`, `options.peers`, `options.endpoint`) (DMN-2120..DMN-2122, DMN-2124).
 *
 * Scheduling policy:
 * - Never runs Whisper/pyannote on CPU-only hosts or when `voice.local === false` (e.g. Dune delegates exclusively).
 * - Probes each reachable worker's live GPU capabilities, `diarizationReady` flag, `activeJobs`, and `queueDepth`.
 * - For `diarize: true`, prefers GPU workers advertising `diarizationReady: true`.
 * - Balances concurrent load across all healthy GPUs (e.g. Apple Silicon MLX `septnesis` + NVIDIA CUDA `electabuzz`
 *   / `togepi`) by lowest effective load `(localInflight + remoteActiveJobs + remoteQueueDepth) / weight`, breaking
 *   ties by idle state, EWMA latency, and round-robin rotation.
 * - Applies short circuit-breaker cooldowns on `unavailable` failures and automatically fails over to the next
 *   healthy GPU worker without loops (`localOnly: true` is always set on outbound peer calls).
 */

import { homedir, hostname } from "node:os";
import { type BackendRuntime, type BackendTranscribeRequest, VoiceBackendError, WhisperMlxBackend } from "./backend.ts";
import {
  loadBuddyPeers,
  loadVoicePeersFile,
  OmfpPeerRpcClient,
  parseEnvVoiceEndpoints,
  peerCandidateUrls,
} from "./peer-client.ts";
import {
  DEFAULT_VOICE_CHUNK_BYTES,
  type TranscribeResult,
  type VoiceEndpoint,
  type VoiceGpuBackend,
  type VoiceOptions,
  type VoicePeerConfig,
  type VoicePeerStatus,
  type VoiceStatus,
  type VoiceWorkerAttribution,
} from "./types.ts";

const COOLDOWN_MS = 15_000;
const DEFAULT_EWMA_MS = 5_000;
const PEER_PROBE_TIMEOUT_MS = 2_500;

interface PeerRuntimeState {
  inflight: number;
  ewmaMs: number;
  cooldownUntil: number;
  client?: OmfpPeerRpcClient;
}

interface CandidateWorker {
  readonly key: string;
  readonly name: string;
  readonly transport: "local" | "omfp-peer" | "http";
  readonly backend: VoiceGpuBackend | "remote";
  readonly gpuName?: string;
  readonly vramMb?: number;
  readonly diarizationReady?: boolean;
  readonly remoteActiveJobs: number;
  readonly remoteQueueDepth: number;
  readonly busy: boolean;
  readonly weight: number;
  readonly peer?: VoicePeerConfig;
  readonly endpoint?: VoiceEndpoint;
  readonly order: number;
}

function endpointName(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return "endpoint";
  }
}

/** Coordinates local GPU execution and peered multi-GPU load balancing for OMFP voice workloads. */
export class VoicePeerPool {
  readonly backend: WhisperMlxBackend;
  readonly chunkBytes: number;

  private readonly homeDir: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly peerStates = new Map<string, PeerRuntimeState>();
  private readonly singleEndpointPinned: boolean;
  private rrCursor = 0;
  private disposed = false;

  constructor(
    private readonly options: VoiceOptions = {},
    runtime: BackendRuntime = {},
  ) {
    this.homeDir = runtime.home ?? homedir();
    this.env = runtime.env ?? process.env;
    this.chunkBytes = Math.max(64 * 1024, options.chunkBytes ?? DEFAULT_VOICE_CHUNK_BYTES);
    this.backend = new WhisperMlxBackend(options, runtime);
    this.singleEndpointPinned =
      this.backend.endpoint !== undefined &&
      options.peers === undefined &&
      options.buddyConfigPath === undefined &&
      options.peersFile === undefined &&
      !this.env.OMFP_WHISPER_ENDPOINTS?.trim();
  }

  get model(): string {
    return this.backend.model;
  }

  get diarizationModel(): string {
    return this.backend.diarizationModel;
  }

  get maxAudioBytes(): number {
    return this.backend.maxAudioBytes;
  }

  get timeoutMs(): number {
    return this.backend.timeoutMs;
  }

  /** Human-readable name for this OMFP host (`options.selfName` -> `buddy.json` `self.name` -> OS hostname). */
  selfName(): string {
    if (this.options.selfName?.trim()) return this.options.selfName.trim();
    if (!this.singleEndpointPinned) {
      const buddy = loadBuddyPeers(this.options.buddyConfigPath, this.homeDir);
      if (buddy.selfName) return buddy.selfName;
    }
    return hostname();
  }

  private getState(key: string): PeerRuntimeState {
    let state = this.peerStates.get(key);
    if (!state) {
      state = { inflight: 0, ewmaMs: DEFAULT_EWMA_MS, cooldownUntil: 0 };
      this.peerStates.set(key, state);
    }
    return state;
  }

  /** Collects the current merged list of remote GPU peers (hot-reloading `buddy.json` and `voice-peers.json`). */
  configuredPeers(): VoicePeerConfig[] {
    if (this.singleEndpointPinned && this.backend.endpoint !== undefined) {
      return [
        {
          name: endpointName(this.backend.endpoint.baseUrl),
          kind: "http",
          url: this.backend.endpoint.baseUrl,
          ...(this.backend.endpoint.apiKey ? { apiKey: this.backend.endpoint.apiKey } : {}),
          ...(this.backend.endpoint.tokenFile ? { tokenFile: this.backend.endpoint.tokenFile } : {}),
        },
      ];
    }

    const self = this.selfName().toLowerCase();
    const byName = new Map<string, VoicePeerConfig>();

    const add = (peer: VoicePeerConfig) => {
      const key = peer.name.trim().toLowerCase();
      if (!key || key === self) return;
      if (!byName.has(key)) byName.set(key, peer);
    };

    // Priority: explicit options.peers > single endpoint > voice-peers.json > buddy.json > OMFP_WHISPER_ENDPOINTS
    if (Array.isArray(this.options.peers)) {
      for (const peer of this.options.peers) add(peer);
    }
    if (this.backend.endpoint !== undefined) {
      add({
        name: endpointName(this.backend.endpoint.baseUrl),
        kind: "http",
        url: this.backend.endpoint.baseUrl,
        ...(this.backend.endpoint.apiKey ? { apiKey: this.backend.endpoint.apiKey } : {}),
        ...(this.backend.endpoint.tokenFile ? { tokenFile: this.backend.endpoint.tokenFile } : {}),
      });
    }
    for (const peer of loadVoicePeersFile(this.options.peersFile, this.homeDir)) add(peer);
    for (const peer of loadBuddyPeers(this.options.buddyConfigPath, this.homeDir).peers) add(peer);
    for (const peer of parseEnvVoiceEndpoints(this.env)) add(peer);

    return [...byName.values()];
  }

  private getOmfpClient(peer: VoicePeerConfig): OmfpPeerRpcClient {
    const state = this.getState(`omfp:${peer.name}`);
    if (!state.client) {
      state.client = new OmfpPeerRpcClient(peer, this.homeDir);
    } else {
      state.client.updateConfig(peer);
    }
    return state.client;
  }

  private async probePeer(peer: VoicePeerConfig, signal?: AbortSignal): Promise<VoicePeerStatus> {
    const kind = peer.kind ?? (peer.tokenFile ? "omfp" : "http");
    const timeout = AbortSignal.timeout(PEER_PROBE_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

    if (kind === "http") {
      const urls = peerCandidateUrls(peer);
      for (const baseUrl of urls) {
        const health = await this.backend.probeHttpHealth(baseUrl, combined);
        if (health?.ok) {
          const state = this.getState(`http:${peer.name}`);
          const activeJobs = Math.max(state.inflight, health.activeJobs);
          return {
            name: peer.name,
            transport: "http",
            ready: health.gpuAvailable,
            backend: health.backend,
            ...(health.gpuName ? { gpuName: health.gpuName } : {}),
            ...(health.vramMb !== undefined ? { vramMb: health.vramMb } : {}),
            ...(health.diarizationReady !== undefined ? { diarizationReady: health.diarizationReady } : {}),
            activeJobs,
            queueDepth: health.queueDepth,
            busy: health.busy || activeJobs > 0 || health.queueDepth > 0,
            endpoint: baseUrl,
            ...(!health.gpuAvailable ? { reason: "Worker reported no usable GPU." } : {}),
          };
        }
      }
      return {
        name: peer.name,
        transport: "http",
        ready: false,
        backend: "none",
        activeJobs: 0,
        queueDepth: 0,
        busy: false,
        ...(urls[0] ? { endpoint: urls[0] } : {}),
        reason: `Cannot reach GPU Whisper HTTP worker at ${urls.join(", ") || "(no url)"}.`,
      };
    }

    // OMFP WebSocket peer
    const client = this.getOmfpClient(peer);
    try {
      const remote = await client.voiceStatus(combined);
      const localReady = remote.localReady ?? (remote.ready && remote.mode !== "remote" && remote.mode !== "pooled");
      const gpuAvailable = remote.gpu ? remote.gpu.available : localReady;
      const state = this.getState(`omfp:${peer.name}`);
      const activeJobs = Math.max(state.inflight, remote.activeJobs ?? 0);
      const queueDepth = remote.queueDepth ?? 0;
      const ready = localReady && gpuAvailable;
      return {
        name: peer.name,
        transport: "omfp-peer",
        ready,
        backend: remote.backend ?? remote.gpu?.backend ?? (ready ? "remote" : "none"),
        ...(remote.gpu?.name ? { gpuName: remote.gpu.name } : {}),
        ...(remote.gpu?.vramMb !== undefined ? { vramMb: remote.gpu.vramMb } : {}),
        ...(remote.diarizationReady !== undefined ? { diarizationReady: remote.diarizationReady } : {}),
        activeJobs,
        queueDepth,
        busy: remote.busy === true || activeJobs > 0 || queueDepth > 0,
        ...(client.currentUrl ? { endpoint: client.currentUrl } : {}),
        ...(!ready ? { reason: remote.reason ?? `Peer ${peer.name} has no local GPU ready for voice inference.` } : {}),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        name: peer.name,
        transport: "omfp-peer",
        ready: false,
        backend: "none",
        activeJobs: 0,
        queueDepth: 0,
        busy: false,
        ...(client.currentUrl ? { endpoint: client.currentUrl } : {}),
        reason: message,
      };
    }
  }

  /** Reports local GPU status or full pooled multi-GPU status across all reachable peers. */
  async status(options: { localOnly?: boolean } = {}, signal?: AbortSignal): Promise<VoiceStatus> {
    const node = this.selfName();
    if (options.localOnly) {
      const local = await this.backend.localStatus(signal);
      return { ...local, node };
    }

    if (this.singleEndpointPinned) {
      const single = await this.backend.status(signal);
      return { ...single, node };
    }

    const peers = this.configuredPeers();
    const [local, peerStatuses] = await Promise.all([
      this.backend.localStatus(signal),
      Promise.all(peers.map((p) => this.probePeer(p, signal))),
    ]);

    const localReady = local.localReady === true;
    const readyPeers = peerStatuses.filter((p) => p.ready);

    // Standalone local host with no peers configured keeps the exact single-node mode.
    if (peers.length === 0) {
      return { ...local, node };
    }

    const poolEntries: VoicePeerStatus[] = [];
    if (this.backend.localAllowed) {
      poolEntries.push({
        name: node,
        transport: "local",
        ready: localReady,
        backend: local.backend ?? "none",
        ...(local.gpu?.name ? { gpuName: local.gpu.name } : {}),
        ...(local.gpu?.vramMb !== undefined ? { vramMb: local.gpu.vramMb } : {}),
        ...(local.diarizationReady !== undefined ? { diarizationReady: local.diarizationReady } : {}),
        activeJobs: local.activeJobs ?? 0,
        queueDepth: local.queueDepth ?? 0,
        busy: local.busy === true,
        ...(!localReady && local.reason ? { reason: local.reason } : {}),
      });
    }
    poolEntries.push(...peerStatuses);

    const anyReady = localReady || readyPeers.length > 0;
    const totalActive = poolEntries.reduce((sum, p) => sum + p.activeJobs, 0);
    const totalQueued = poolEntries.reduce((sum, p) => sum + p.queueDepth, 0);
    const anyDiarizationReady = poolEntries.some((p) => p.ready && p.diarizationReady === true);
    const allDiarizationKnownFalse =
      anyReady && poolEntries.filter((p) => p.ready).every((p) => p.diarizationReady === false);

    const reason = anyReady
      ? undefined
      : [local.reason, ...peerStatuses.map((p) => `${p.name}: ${p.reason ?? "unavailable"}`)]
          .filter(Boolean)
          .join(" | ");

    return {
      enabled: true,
      mode: anyReady ? "pooled" : "unavailable",
      ready: anyReady,
      platform: local.platform,
      arch: local.arch,
      model: this.model,
      diarizationModel: this.diarizationModel,
      node,
      localReady,
      ...(localReady && local.backend
        ? { backend: local.backend }
        : readyPeers[0]
          ? { backend: readyPeers[0].backend }
          : { backend: "none" }),
      ...(local.gpu ? { gpu: local.gpu } : {}),
      ...(anyDiarizationReady
        ? { diarizationReady: true }
        : allDiarizationKnownFalse
          ? { diarizationReady: false }
          : {}),
      ...(local.diarizationRuntime !== undefined ? { diarizationRuntime: local.diarizationRuntime } : {}),
      activeJobs: totalActive,
      queueDepth: totalQueued,
      busy: anyReady && poolEntries.filter((p) => p.ready).every((p) => p.busy),
      ...(local.python ? { python: local.python } : {}),
      peers: poolEntries,
      ...(reason ? { reason } : {}),
    };
  }

  /**
   * Executes a transcription on the best available GPU worker in the pool, automatically balancing concurrent
   * calls across GPUs and failing over when a peer is unreachable.
   */
  async transcribe(
    request: BackendTranscribeRequest,
    options: {
      readonly localOnly?: boolean;
      readonly onProgress?: (note: string) => void;
    } = {},
    signal?: AbortSignal,
  ): Promise<TranscribeResult> {
    if (this.disposed) {
      throw new VoiceBackendError("unavailable", "Whisper voice pool was disposed.");
    }
    this.backend.validateRequest(request);

    const node = this.selfName();

    if (options.localOnly) {
      const localStatus = await this.backend.localStatus(signal);
      if (!localStatus.localReady) {
        throw new VoiceBackendError(
          "unavailable",
          localStatus.reason ?? `Node ${node} has no local GPU available for voice inference.`,
        );
      }
      options.onProgress?.(
        `Running on ${node} (${localStatus.backend ?? "gpu"}${localStatus.gpu?.name ? ` — ${localStatus.gpu.name}` : ""})…`,
      );
      const result = await this.backend.transcribeLocalOnly(request, signal);
      return {
        ...result,
        worker: {
          name: node,
          transport: "local",
          backend: localStatus.backend ?? "mlx",
          ...(localStatus.gpu?.name ? { gpuName: localStatus.gpu.name } : {}),
        },
      };
    }

    if (this.singleEndpointPinned && this.backend.endpoint !== undefined) {
      const ep = this.backend.endpoint;
      const name = endpointName(ep.baseUrl);
      const result = await this.backend.transcribeOverHttp(ep, request, { uploadLocalFile: true }, signal);
      return {
        ...result,
        worker: result.worker ?? { name, transport: "http", backend: "remote" },
      };
    }

    const peers = this.configuredPeers();
    const [localStatus, peerStatuses] = await Promise.all([
      this.backend.localStatus(signal),
      Promise.all(peers.map((p) => this.probePeer(p, signal))),
    ]);

    const candidates: CandidateWorker[] = [];
    let order = 0;

    if (this.backend.localAllowed && localStatus.localReady === true) {
      candidates.push({
        key: "local",
        name: node,
        transport: "local",
        backend: localStatus.backend ?? "mlx",
        ...(localStatus.gpu?.name ? { gpuName: localStatus.gpu.name } : {}),
        ...(localStatus.gpu?.vramMb !== undefined ? { vramMb: localStatus.gpu.vramMb } : {}),
        ...(localStatus.diarizationReady !== undefined ? { diarizationReady: localStatus.diarizationReady } : {}),
        remoteActiveJobs: localStatus.activeJobs ?? 0,
        remoteQueueDepth: localStatus.queueDepth ?? 0,
        busy: localStatus.busy === true,
        weight: 1,
        order: order++,
      });
    }

    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      const status = peerStatuses[i];
      if (!peer || !status?.ready) continue;
      const kind = peer.kind ?? (peer.tokenFile ? "omfp" : "http");
      const endpoint: VoiceEndpoint | undefined =
        kind === "http" && status.endpoint
          ? {
              baseUrl: status.endpoint,
              ...(peer.apiKey ? { apiKey: peer.apiKey } : {}),
              ...(peer.tokenFile ? { tokenFile: peer.tokenFile } : {}),
            }
          : undefined;
      candidates.push({
        key: `${kind}:${peer.name}`,
        name: peer.name,
        transport: kind === "http" ? "http" : "omfp-peer",
        backend: status.backend,
        ...(status.gpuName ? { gpuName: status.gpuName } : {}),
        ...(status.vramMb !== undefined ? { vramMb: status.vramMb } : {}),
        ...(status.diarizationReady !== undefined ? { diarizationReady: status.diarizationReady } : {}),
        remoteActiveJobs: status.activeJobs,
        remoteQueueDepth: status.queueDepth,
        busy: status.busy,
        weight: peer.weight ?? 1,
        peer,
        ...(endpoint ? { endpoint } : {}),
        order: order++,
      });
    }

    if (candidates.length === 0) {
      const detail = [localStatus.reason, ...peerStatuses.map((p) => `${p.name}: ${p.reason ?? "unavailable"}`)]
        .filter(Boolean)
        .join(" | ");
      throw new VoiceBackendError(
        "unavailable",
        detail ||
          "No GPU Whisper worker is reachable locally or across OMFP peers. Enable voice on a MacBook or CUDA GPU peer.",
      );
    }

    const now = Date.now();
    const diarize = request.diarize === true;
    const cursor = this.rrCursor++;

    const scoreDiarize = (c: CandidateWorker): number => {
      if (!diarize) return 0;
      if (c.diarizationReady === true) return 0;
      if (c.diarizationReady === undefined) return 1;
      return 2;
    };

    const effectiveLoad = (c: CandidateWorker): number => {
      const state = this.getState(c.key);
      // Combine synchronously tracked local inflight dispatches + remote reported queue/active jobs.
      const total = Math.max(state.inflight, c.remoteActiveJobs) + c.remoteQueueDepth;
      return total / Math.max(0.1, c.weight);
    };

    const ranked = [...candidates].sort((a, b) => {
      const sa = this.getState(a.key);
      const sb = this.getState(b.key);
      const aCool = sa.cooldownUntil > now ? 1 : 0;
      const bCool = sb.cooldownUntil > now ? 1 : 0;
      if (aCool !== bCool) return aCool - bCool;

      const da = scoreDiarize(a);
      const db = scoreDiarize(b);
      if (da !== db) return da - db;

      const la = effectiveLoad(a);
      const lb = effectiveLoad(b);
      if (Math.abs(la - lb) > 0.001) return la - lb;

      const aBusy = a.busy || sa.inflight > 0 ? 1 : 0;
      const bBusy = b.busy || sb.inflight > 0 ? 1 : 0;
      if (aBusy !== bBusy) return aBusy - bBusy;

      if (Math.abs(sa.ewmaMs - sb.ewmaMs) > 500) return sa.ewmaMs - sb.ewmaMs;

      const ra = (a.order + cursor) % candidates.length;
      const rb = (b.order + cursor) % candidates.length;
      return ra - rb;
    });

    const errors: string[] = [];
    let lastError: VoiceBackendError | undefined;

    for (const candidate of ranked) {
      if (signal?.aborted) {
        throw new VoiceBackendError("internal", "Transcription cancelled.");
      }

      const state = this.getState(candidate.key);
      state.inflight++;
      const startedAt = Date.now();
      const label = `${candidate.name} (${candidate.backend}${candidate.gpuName ? ` — ${candidate.gpuName}` : ""})`;
      options.onProgress?.(diarize ? `Transcribing and diarizing on ${label}…` : `Transcribing on ${label}…`);

      try {
        let result: TranscribeResult;
        if (candidate.transport === "local") {
          result = await this.backend.transcribeLocalOnly(request, signal);
        } else if (candidate.transport === "http" && candidate.endpoint) {
          result = await this.backend.transcribeOverHttp(
            candidate.endpoint,
            request,
            { uploadLocalFile: true },
            signal,
          );
        } else if (candidate.transport === "omfp-peer" && candidate.peer) {
          const client = this.getOmfpClient(candidate.peer);
          result = await client.transcribeChunked(
            request,
            {
              chunkBytes: this.chunkBytes,
              timeoutMs: this.timeoutMs,
              ...(options.onProgress ? { onProgress: options.onProgress } : {}),
            },
            signal,
          );
        } else {
          throw new VoiceBackendError("unavailable", `${candidate.name}: invalid worker transport`);
        }

        const elapsed = Math.max(50, Date.now() - startedAt);
        state.ewmaMs = Math.round(state.ewmaMs * 0.7 + elapsed * 0.3);
        state.cooldownUntil = 0;

        const worker: VoiceWorkerAttribution = {
          name: candidate.name,
          transport: candidate.transport,
          backend: result.worker?.backend ?? candidate.backend,
          ...((result.worker?.gpuName ?? candidate.gpuName)
            ? { gpuName: result.worker?.gpuName ?? candidate.gpuName }
            : {}),
        };
        return { ...result, worker };
      } catch (err) {
        if (signal?.aborted) {
          throw new VoiceBackendError("internal", "Transcription cancelled.");
        }
        const vErr =
          err instanceof VoiceBackendError
            ? err
            : new VoiceBackendError("internal", err instanceof Error ? err.message : String(err));

        if (vErr.code === "bad_request") {
          throw vErr;
        }
        if (vErr.code === "unavailable" || vErr.code === "internal") {
          state.cooldownUntil = Date.now() + COOLDOWN_MS;
        }
        // Fail over on unavailable/internal worker errors (e.g. peer offline or CUDA OOM), or on unauthorized during
        // diarization (so another GPU peer with a HuggingFace token can satisfy the request seamlessly).
        const canFailover =
          vErr.code === "unavailable" || vErr.code === "internal" || (diarize && vErr.code === "unauthorized");
        lastError = vErr;
        errors.push(`${candidate.name}: ${vErr.message}`);
        if (!canFailover) {
          throw vErr;
        }
      } finally {
        state.inflight = Math.max(0, state.inflight - 1);
      }
    }

    if (errors.length === 1 && lastError) {
      throw lastError;
    }
    throw new VoiceBackendError(
      lastError?.code ?? "unavailable",
      `All GPU voice workers failed (${errors.join("; ")})`,
    );
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const state of this.peerStates.values()) {
      state.client?.dispose();
    }
    this.peerStates.clear();
    await this.backend.dispose();
  }
}
