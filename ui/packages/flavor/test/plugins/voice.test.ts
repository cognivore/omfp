/**
 * Tests for `@omfp/flavor`'s opt-in GPU-pooled Whisper voice recognition, multi-GPU peer scheduling,
 * chunked async job RPCs, Nemotron/pyannote speaker diarization, and `transcribe_audio` agent tool
 * (DMN-2120..DMN-2122, DMN-2124, DMN-2128, DMN-2130..DMN-2132, AGT-559, AGT-560).
 */

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerFrame } from "@omfp/protocol";
import { DeclaredToolMethods } from "../../../daemon/src/features/declared-tools.ts";
import { resultOf } from "../../../daemon/test/kernel/support.ts";
import {
  DEFAULT_DIARIZATION_MODEL,
  DEFAULT_HF_TOKEN_RAGEVEIL_PATH,
  DEFAULT_WHISPER_MODEL,
  FALLBACK_DIARIZATION_MODEL,
  findWhisperPython,
  formatToolOutput,
  isAppleSiliconMac,
  parseTranscribeResult,
  TRANSCRIBE_TOOL_NAME,
  transcribeAudioTool,
  VoiceBackendError,
  type VoiceJobSnapshot,
  VoicePeerPool,
  type VoiceStatus,
  WhisperMlxBackend,
} from "../../src/voice/index.ts";
import { FlavorDaemon } from "./daemon.ts";

const USER_HOST = new URL("../../../daemon/src/hosts/user.ts", import.meta.url);

const tempDirs: string[] = [];
const daemons: FlavorDaemon[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const disposables: Array<{ dispose(): Promise<void> }> = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const item of disposables.splice(0)) await item.dispose();
  for (const server of servers.splice(0)) server.stop(true);
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeWhisperOptions {
  apiKey?: string;
  backend?: "mlx" | "cuda" | "rocm";
  gpuName?: string;
  vramMb?: number;
  diarizationReady?: boolean;
  delayMs?: number;
  failStatus?: number;
  failDiarizeUnauthorized?: boolean;
  label?: string;
}

/** Spins up a loopback fake GPU Whisper HTTP server with live `/health` load telemetry. */
function fakeWhisperServer(options: FakeWhisperOptions = {}) {
  const requests: { url: string; auth: string | null; body?: Record<string, unknown> }[] = [];
  let activeJobs = 0;
  let maxConcurrent = 0;
  let failOnce = false;

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") {
        requests.push({ url: url.pathname, auth: req.headers.get("authorization") });
        return Response.json({
          ok: true,
          platform: options.backend === "cuda" ? "linux" : "darwin",
          arch: options.backend === "cuda" ? "x86_64" : "arm64",
          backend: options.backend ?? "mlx",
          gpuAvailable: true,
          gpuName:
            options.gpuName ?? (options.backend === "cuda" ? "NVIDIA GeForce GTX 1660 Ti" : "Apple Silicon (MLX)"),
          ...(options.vramMb !== undefined ? { vramMb: options.vramMb } : {}),
          diarizationReady: options.diarizationReady ?? true,
          activeJobs,
          queueDepth: 0,
          busy: activeJobs > 0,
          model: DEFAULT_WHISPER_MODEL,
          diarizationModel: DEFAULT_DIARIZATION_MODEL,
        });
      }
      if (req.method === "POST" && url.pathname === "/v1/transcribe") {
        const auth = req.headers.get("authorization");
        if (options.apiKey && auth !== `Bearer ${options.apiKey}`) {
          return Response.json(
            { error: { code: "unauthorized", message: "Missing or invalid bearer token." } },
            { status: 401 },
          );
        }
        if (options.failStatus !== undefined || failOnce) {
          failOnce = false;
          return Response.json(
            { error: { code: "internal", message: "Simulated GPU worker failure." } },
            { status: options.failStatus ?? 503 },
          );
        }
        const body = (await req.json()) as Record<string, unknown>;
        requests.push({ url: url.pathname, auth, body });
        if (options.failDiarizeUnauthorized && body.diarize === true) {
          return Response.json(
            { error: { code: "missing_hf_token", message: "Missing HF_TOKEN on this GPU node." } },
            { status: 401 },
          );
        }

        activeJobs++;
        if (activeJobs > maxConcurrent) maxConcurrent = activeJobs;
        try {
          if (options.delayMs && options.delayMs > 0) {
            await new Promise((r) => setTimeout(r, options.delayMs));
          }
          const diarized = body.diarize === true;
          const format = typeof body.format === "string" ? body.format : "text";
          const decodedBytes =
            typeof body.audioBase64 === "string" ? Buffer.from(body.audioBase64, "base64").length : 0;
          const who = options.label ?? "MacBook";
          const segments = diarized
            ? [
                { start: 0, end: 1.5, text: `Hello from ${who}.`, speakerId: "SPEAKER_00", speaker: "Skittish Banana" },
                { start: 1.6, end: 3.1, text: "Diarization works.", speakerId: "SPEAKER_01", speaker: "Pensive Owl" },
              ]
            : [{ start: 0, end: 1.5, text: `Transcribed ${decodedBytes} bytes on ${who}.` }];
          const speakers = diarized ? { SPEAKER_00: "Skittish Banana", SPEAKER_01: "Pensive Owl" } : undefined;
          const text = segments.map((s) => s.text).join(" ");
          const formatted =
            format === "json"
              ? JSON.stringify({ model: body.model, diarized, speakers, segments }, null, 2)
              : format === "timestamped"
                ? segments
                    .map((s) =>
                      "speaker" in s
                        ? `[00:00.000 --> 00:01.500] ${s.speaker}: ${s.text}`
                        : `[00:00.000 --> 00:01.500] ${s.text}`,
                    )
                    .join("\n")
                : diarized
                  ? segments.map((s) => `${"speaker" in s ? s.speaker : "Unknown"}: ${s.text}`).join("\n\n")
                  : text;
          return Response.json({
            model: body.model ?? DEFAULT_WHISPER_MODEL,
            ...(diarized ? { diarizationModel: body.diarizationModel ?? DEFAULT_DIARIZATION_MODEL, speakers } : {}),
            diarized,
            format,
            language: body.language ?? "en",
            durationSeconds: diarized ? 3.1 : 1.5,
            text,
            formatted,
            segments,
          });
        } finally {
          activeJobs--;
        }
      }
      return new Response("Not found", { status: 404 });
    },
  });
  servers.push(server);
  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
    requests,
    get maxConcurrent() {
      return maxConcurrent;
    },
    triggerFailOnce() {
      failOnce = true;
    },
  };
}

describe("WhisperMlxBackend platform/GPU enforcement and local discovery", () => {
  // spec: DMN-2121
  test("refuses CPU-only Linux hosts and local:false hosts without configured GPU peers", async () => {
    expect(isAppleSiliconMac("darwin", "arm64")).toBe(true);
    expect(isAppleSiliconMac("darwin", "x64")).toBe(false);
    expect(isAppleSiliconMac("linux", "x64")).toBe(false);

    const linuxBackend = new WhisperMlxBackend(
      {},
      { platform: "linux", arch: "x64", home: makeTempDir("empty-"), env: {} },
    );
    disposables.push(linuxBackend);
    const status = await linuxBackend.status();
    expect(status).toMatchObject({
      enabled: true,
      mode: "unavailable",
      ready: false,
      localReady: false,
      platform: "linux",
      arch: "x64",
      model: DEFAULT_WHISPER_MODEL,
      diarizationModel: DEFAULT_DIARIZATION_MODEL,
    });
    expect(status.reason).toContain("Apple Silicon MacBook");
    expect(status.reason).toContain("voice.endpoint");

    await expect(linuxBackend.transcribe({ audioBase64: Buffer.from("audio").toString("base64") })).rejects.toThrow(
      VoiceBackendError,
    );

    // Explicit local: false (e.g. Dune) never attempts local inference even on Apple Silicon.
    const disabledLocal = new WhisperMlxBackend(
      { local: false },
      { platform: "darwin", arch: "arm64", home: makeTempDir("disabled-"), env: {} },
    );
    disposables.push(disabledLocal);
    const disabledStatus = await disabledLocal.status();
    expect(disabledStatus.ready).toBe(false);
    expect(disabledStatus.localReady).toBe(false);
    expect(disabledStatus.reason).toContain("voice.local: false");
    await expect(
      disabledLocal.transcribeLocalOnly({ audioBase64: Buffer.from("audio").toString("base64") }),
    ).rejects.toThrow(VoiceBackendError);
  });

  // spec: DMN-2121
  test("auto-discovers ~/whisper-mlx/.venv/bin/python3 on an Apple Silicon MacBook and CUDA venv on Linux GPU", async () => {
    const fakeHome = makeTempDir("omfp-whisper-home-");
    const venvBin = join(fakeHome, "whisper-mlx", ".venv", "bin");
    mkdirSync(venvBin, { recursive: true });
    const fakePy = join(venvBin, "python3");
    writeFileSync(fakePy, "#!/bin/sh\nexit 0\n");
    chmodSync(fakePy, 0o755);

    expect(findWhisperPython({}, {}, fakeHome)).toBe(fakePy);

    const macBackend = new WhisperMlxBackend({}, { platform: "darwin", arch: "arm64", home: fakeHome, env: {} });
    disposables.push(macBackend);
    const status = await macBackend.status();
    expect(status).toMatchObject({
      enabled: true,
      mode: "local-server",
      ready: true,
      localReady: true,
      backend: "mlx",
      platform: "darwin",
      arch: "arm64",
      model: DEFAULT_WHISPER_MODEL,
      diarizationModel: DEFAULT_DIARIZATION_MODEL,
      python: fakePy,
    });

    // Linux CUDA GPU laptop (e.g. electabuzz / togepi) with ~/whisper-gpu/.venv
    const gpuHome = makeTempDir("omfp-whisper-cuda-");
    const gpuBin = join(gpuHome, "whisper-gpu", ".venv", "bin");
    mkdirSync(gpuBin, { recursive: true });
    const cudaPy = join(gpuBin, "python3");
    writeFileSync(cudaPy, "#!/bin/sh\nexit 0\n");
    chmodSync(cudaPy, 0o755);

    const cudaBackend = new WhisperMlxBackend(
      {},
      {
        platform: "linux",
        arch: "x64",
        home: gpuHome,
        env: {},
        gpu: {
          available: true,
          backend: "cuda",
          name: "NVIDIA GeForce RTX 2070",
          vramMb: 8192,
          computeCapability: "7.5",
        },
        diarizationReady: true,
      },
    );
    disposables.push(cudaBackend);
    const cudaStatus = await cudaBackend.status();
    expect(cudaStatus).toMatchObject({
      mode: "local-server",
      ready: true,
      localReady: true,
      backend: "cuda",
      diarizationReady: true,
      python: cudaPy,
      gpu: { available: true, backend: "cuda", name: "NVIDIA GeForce RTX 2070", vramMb: 8192 },
    });
  });

  // spec: DMN-2121, DMN-2128
  test("reads the worker's own GPU probe on a Linux CUDA host before any local server runs", async () => {
    const dir = makeTempDir("omfp-whisper-probe-");
    // The worker prints the GPU's fields at the top level (`probe_report` in whisper_mlx_worker.py).
    const probeWorker = (report: Record<string, unknown>): string => {
      const file = join(dir, `probe-${String(report.backend)}.ts`);
      writeFileSync(
        file,
        `
        const args = process.argv.slice(2);
        if (!args.includes("--probe-gpu")) process.exit(2);
        const report = ${JSON.stringify(report)};
        console.log(JSON.stringify({ ...report, diarizationModel: args[args.indexOf("--diarization-model") + 1] }));
        `,
      );
      return file;
    };

    const cuda = new WhisperMlxBackend(
      { python: process.execPath },
      {
        platform: "linux",
        arch: "x64",
        home: makeTempDir("probe-home-"),
        env: {},
        workerScript: probeWorker({
          available: true,
          backend: "cuda",
          name: "NVIDIA GeForce RTX 2070 SUPER",
          vramMb: 8192,
          computeCapability: "7.5",
          platform: "linux",
          arch: "x86_64",
          model: "large-v3",
          diarizationReady: true,
          diarizationRuntime: "transformers",
        }),
      },
    );
    disposables.push(cuda);
    expect(await cuda.status()).toMatchObject({
      mode: "local-server",
      ready: true,
      localReady: true,
      backend: "cuda",
      gpu: {
        available: true,
        backend: "cuda",
        name: "NVIDIA GeForce RTX 2070 SUPER",
        vramMb: 8192,
        computeCapability: "7.5",
      },
      diarizationModel: "nvidia/Nemotron-3-Diarization",
      diarizationReady: true,
      diarizationRuntime: "transformers",
    });

    const cpuOnly = new WhisperMlxBackend(
      { python: process.execPath },
      {
        platform: "linux",
        arch: "x64",
        home: makeTempDir("probe-home-"),
        env: {},
        workerScript: probeWorker({
          available: false,
          backend: "none",
          name: "No supported GPU detected",
          platform: "linux",
          arch: "x86_64",
          model: "large-v3",
          diarizationReady: false,
        }),
      },
    );
    disposables.push(cpuOnly);
    const cpuStatus = await cpuOnly.status();
    expect(cpuStatus).toMatchObject({ mode: "unavailable", ready: false, localReady: false, backend: "none" });
    expect(cpuStatus.reason).toContain("CPU-only");
  });

  // spec: DMN-2128, DMN-2130, AGT-560
  test("configures Nemotron 3 Diarization by default and keeps what a worker reports about its diarizer", async () => {
    expect(DEFAULT_DIARIZATION_MODEL).toBe("nvidia/Nemotron-3-Diarization");
    expect(FALLBACK_DIARIZATION_MODEL).toBe("pyannote/speaker-diarization-community-1");

    const dir = makeTempDir("omfp-whisper-diar-model-");
    const echoWorker = join(dir, "echo-worker.ts");
    writeFileSync(
      echoWorker,
      `
      const args = process.argv.slice(2);
      const model = args[args.indexOf("--diarization-model") + 1];
      console.log(JSON.stringify({
        model: "${DEFAULT_WHISPER_MODEL}",
        diarized: true,
        diarizationModel: model,
        format: "text",
        text: model,
        formatted: model,
        durationSeconds: 0.5,
        segments: [{ start: 0, end: 0.5, text: model }],
      }));
      `,
    );
    const runtime = {
      platform: "darwin",
      arch: "arm64",
      workerScript: echoWorker,
      gpu: { available: true, backend: "mlx" as const, name: "Apple Silicon (MLX)" },
    };
    const audioBase64 = Buffer.from("clip").toString("base64");

    const byDefault = new WhisperMlxBackend(
      { python: process.execPath, execution: "subprocess" },
      { ...runtime, env: {} },
    );
    disposables.push(byDefault);
    expect((await byDefault.transcribe({ audioBase64, diarize: true })).diarizationModel).toBe(
      "nvidia/Nemotron-3-Diarization",
    );

    const configured = new WhisperMlxBackend(
      { python: process.execPath, execution: "subprocess", diarizationModel: FALLBACK_DIARIZATION_MODEL },
      { ...runtime, env: {} },
    );
    disposables.push(configured);
    expect((await configured.transcribe({ audioBase64, diarize: true })).diarizationModel).toBe(
      FALLBACK_DIARIZATION_MODEL,
    );

    const fromEnv = new WhisperMlxBackend(
      { python: process.execPath, execution: "subprocess" },
      { ...runtime, env: { OMFP_WHISPER_DIARIZATION_MODEL: "/srv/models/Nemotron-3-Diarization" } },
    );
    disposables.push(fromEnv);
    expect((await fromEnv.transcribe({ audioBase64, diarize: true })).diarizationModel).toBe(
      "/srv/models/Nemotron-3-Diarization",
    );

    const fallback = {
      requestedModel: "nvidia/Nemotron-3-Diarization",
      reason: "speaker_limit",
      message:
        "Nemotron 3 Diarization tracks at most 8 speakers and numSpeakers is 12. " +
        "pyannote/speaker-diarization-community-1 diarized this recording instead.",
    };
    const reported = {
      model: "large-v3",
      diarized: true,
      diarizationModel: FALLBACK_DIARIZATION_MODEL,
      diarizationRuntime: "pyannote.audio",
      diarizationFallback: fallback,
      format: "text",
      text: "Hello. Hi.",
      formatted: "Brave Otter: Hello.\n\nCalm Fox: Hi.",
      durationSeconds: 2,
      speakers: { SPEAKER_00: "Brave Otter", SPEAKER_01: "Calm Fox" },
      segments: [],
    };
    const parsed = parseTranscribeResult(reported);
    expect(parsed.diarizationRuntime).toBe("pyannote.audio");
    expect(parsed.diarizationFallback).toEqual(fallback);
    expect(formatToolOutput(parsed)).toContain(`Diarization: ${FALLBACK_DIARIZATION_MODEL} — ${fallback.message}`);
    // A fallback note the client cannot read in full is left out, never guessed.
    expect(
      parseTranscribeResult({ ...reported, diarizationFallback: { reason: "speaker_limit" } }).diarizationFallback,
    ).toBeUndefined();
  });

  // spec: DMN-2124, DMN-2130
  test("remote GPU HTTP endpoint authenticates with bearer token and uploads workspace audio bytes", async () => {
    const dir = makeTempDir("omfp-whisper-remote-");
    const audioPath = join(dir, "standup.m4a");
    writeFileSync(audioPath, Buffer.from("fake-m4a-payload-bytes"));
    const tokenFile = join(dir, "whisper.token");
    writeFileSync(tokenFile, "secret-token-xyz\n", { mode: 0o600 });

    const remote = fakeWhisperServer({ apiKey: "secret-token-xyz", label: "MacBook" });
    const backend = new WhisperMlxBackend(
      {
        endpoint: { baseUrl: remote.url, tokenFile },
        hfTokenRageveilPath: DEFAULT_HF_TOKEN_RAGEVEIL_PATH,
      },
      { platform: "linux", arch: "x64", env: {} },
    );
    disposables.push(backend);

    const status = await backend.status();
    expect(status).toMatchObject({ mode: "remote", ready: true, endpoint: remote.url, backend: "mlx" });

    const result = await backend.transcribe({
      filePath: audioPath,
      diarize: true,
      numSpeakers: 2,
      wordLevel: true,
      format: "timestamped",
      language: "en",
    });

    expect(result.diarized).toBe(true);
    expect(result.model).toBe(DEFAULT_WHISPER_MODEL);
    expect(result.diarizationModel).toBe(DEFAULT_DIARIZATION_MODEL);
    expect(result.speakers).toEqual({ SPEAKER_00: "Skittish Banana", SPEAKER_01: "Pensive Owl" });
    expect(result.formatted).toContain("Skittish Banana: Hello from MacBook.");

    const postReq = remote.requests.find((r) => r.url === "/v1/transcribe");
    expect(postReq?.auth).toBe("Bearer secret-token-xyz");
    expect(postReq?.body?.filename).toBe("standup.m4a");
    expect(postReq?.body?.audioBase64).toBe(Buffer.from("fake-m4a-payload-bytes").toString("base64"));
    expect(postReq?.body?.hfTokenRageveilPath).toBe(DEFAULT_HF_TOKEN_RAGEVEIL_PATH);
    expect(postReq?.body?.numSpeakers).toBe(2);
    expect(postReq?.body?.wordLevel).toBe(true);
  });

  // spec: DMN-2122, DMN-2124
  test("managed local GPU server starts lazily with 0600 token, serves requests, and cleans up on dispose", async () => {
    const dir = makeTempDir("omfp-whisper-managed-");
    const sharedDir = join(dir, "shared");
    const fakeServerScript = join(dir, "fake-server.ts");
    writeFileSync(
      fakeServerScript,
      `
      import { readFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const tokenFile = args[args.indexOf("--token-file") + 1];
      const expected = readFileSync(tokenFile, "utf8").trim();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/health") return Response.json({ ok: true, backend: "mlx", gpuAvailable: true, activeJobs: 0, queueDepth: 0, busy: false });
          if (url.pathname === "/v1/transcribe") {
            if (req.headers.get("authorization") !== "Bearer " + expected) {
              return Response.json({ error: { code: "unauthorized", message: "bad token" } }, { status: 401 });
            }
            const body = await req.json();
            return Response.json({
              model: "${DEFAULT_WHISPER_MODEL}",
              diarized: false,
              format: "text",
              text: "from managed server " + (body.path ? "path" : "base64"),
              formatted: "from managed server " + (body.path ? "path" : "base64"),
              durationSeconds: 1.0,
              segments: [{ start: 0, end: 1.0, text: "from managed server" }],
            });
          }
          return new Response("not found", { status: 404 });
        },
      });
      console.log(JSON.stringify({ ready: true, url: "http://127.0.0.1:" + server.port, pid: process.pid }));
      `,
    );

    const bunExe = process.execPath;
    const manager = new WhisperMlxBackend(
      { python: bunExe, execution: "server" },
      {
        platform: "darwin",
        arch: "arm64",
        sharedDir,
        manageLocalServer: true,
        serverScript: fakeServerScript,
        env: {},
        gpu: { available: true, backend: "mlx", name: "Apple Silicon (MLX)" },
      },
    );
    disposables.push(manager);

    const audioFile = join(dir, "clip.wav");
    writeFileSync(audioFile, Buffer.from("RIFF1234"));

    const r1 = await manager.transcribe({ filePath: audioFile });
    expect(r1.text).toBe("from managed server path");
    expect(existsSync(join(sharedDir, "server.json"))).toBe(true);
    expect(existsSync(join(sharedDir, "server.token"))).toBe(true);

    const workspaceReader = new WhisperMlxBackend(
      { python: bunExe, execution: "server" },
      {
        platform: "darwin",
        arch: "arm64",
        sharedDir,
        manageLocalServer: false,
        serverScript: fakeServerScript,
        env: {},
        gpu: { available: true, backend: "mlx", name: "Apple Silicon (MLX)" },
      },
    );
    disposables.push(workspaceReader);
    const r2 = await workspaceReader.transcribe({ audioBase64: Buffer.from("xyz").toString("base64") });
    expect(r2.text).toBe("from managed server base64");

    await manager.dispose();
    expect(existsSync(join(sharedDir, "server.json"))).toBe(false);
    expect(existsSync(join(sharedDir, "server.token"))).toBe(false);
  });

  // spec: DMN-2132
  test("tells its managed server how long idle models may stay loaded", async () => {
    const dir = makeTempDir("omfp-whisper-idle-");
    const echoServer = join(dir, "echo-server.ts");
    writeFileSync(
      echoServer,
      `
      const args = process.argv.slice(2);
      const at = args.indexOf("--idle-unload-seconds");
      const idle = at === -1 ? "server default" : args[at + 1];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/health") return Response.json({ ok: true, backend: "mlx", gpuAvailable: true, activeJobs: 0, queueDepth: 0, busy: false });
          return Response.json({ model: "m", diarized: false, format: "text", text: idle, formatted: idle, durationSeconds: 1, segments: [] });
        },
      });
      console.log(JSON.stringify({ ready: true, url: "http://127.0.0.1:" + server.port, pid: process.pid }));
      `,
    );
    const idleSetting = async (options: { idleUnloadSeconds?: number }, name: string): Promise<string> => {
      const backend = new WhisperMlxBackend(
        { python: process.execPath, execution: "server", ...options },
        {
          platform: "darwin",
          arch: "arm64",
          sharedDir: join(dir, name),
          manageLocalServer: true,
          serverScript: echoServer,
          env: {},
          gpu: { available: true, backend: "mlx", name: "Apple Silicon (MLX)" },
        },
      );
      disposables.push(backend);
      return (await backend.transcribe({ audioBase64: Buffer.from("clip").toString("base64") })).text;
    };

    expect(await idleSetting({}, "default")).toBe("server default");
    expect(await idleSetting({ idleUnloadSeconds: 300 }, "five-minutes")).toBe("300");
    expect(await idleSetting({ idleUnloadSeconds: 0 }, "never")).toBe("0");
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new WhisperMlxBackend({ idleUnloadSeconds: bad }, { env: {} })).toThrow(
        "voice.idleUnloadSeconds must be a number of seconds, 0 or more",
      );
    }
  });

  // spec: DMN-2128
  test("subprocess execution pipes base64 audio to stdin and parses JSON transcript", async () => {
    const dir = makeTempDir("omfp-whisper-subproc-");
    const fakeWorker = join(dir, "fake-worker.ts");
    writeFileSync(
      fakeWorker,
      `
      const args = process.argv.slice(2);
      const chunks = [];
      for await (const c of Bun.stdin.stream()) chunks.push(c);
      const size = Buffer.concat(chunks).length;
      const diarize = args.includes("--diarize");
      console.log(JSON.stringify({
        model: "${DEFAULT_WHISPER_MODEL}",
        diarized: diarize,
        format: "text",
        text: "stdin bytes " + size,
        formatted: "stdin bytes " + size,
        durationSeconds: 0.5,
        segments: [{ start: 0, end: 0.5, text: "stdin bytes " + size }],
      }));
      `,
    );

    const backend = new WhisperMlxBackend(
      { python: process.execPath, execution: "subprocess" },
      {
        platform: "darwin",
        arch: "arm64",
        workerScript: fakeWorker,
        env: {},
        gpu: { available: true, backend: "mlx", name: "Apple Silicon (MLX)" },
      },
    );
    disposables.push(backend);
    const res = await backend.transcribe({
      audioBase64: Buffer.from("hello-whisper").toString("base64"),
      mimeType: "audio/webm",
      diarize: true,
    });
    expect(res.text).toBe("stdin bytes 13");
    expect(res.diarized).toBe(true);
  });
});

describe("VoicePeerPool multi-GPU load balancing, diarization preference, and failover", () => {
  // spec: DMN-2121, DMN-2124
  test("pools concurrent jobs across multiple heterogeneous GPUs (MLX + CUDA) with Dune local:false", async () => {
    const septnesis = fakeWhisperServer({
      backend: "mlx",
      gpuName: "Apple Silicon (MLX)",
      diarizationReady: true,
      delayMs: 120,
      label: "septnesis",
    });
    const electabuzz = fakeWhisperServer({
      backend: "cuda",
      gpuName: "NVIDIA GeForce GTX 1660 Ti",
      vramMb: 6144,
      diarizationReady: false,
      delayMs: 120,
      label: "electabuzz",
    });
    const togepi = fakeWhisperServer({
      backend: "cuda",
      gpuName: "NVIDIA GeForce RTX 2060",
      vramMb: 6144,
      diarizationReady: false,
      delayMs: 120,
      label: "togepi",
    });

    const pool = new VoicePeerPool(
      {
        local: false,
        selfName: "dune",
        buddyConfigPath: false,
        peersFile: false,
        peers: [
          { name: "septnesis", kind: "http", url: septnesis.url },
          { name: "electabuzz", kind: "http", url: electabuzz.url },
          { name: "togepi", kind: "http", url: togepi.url },
        ],
      },
      { platform: "linux", arch: "x64", env: {} },
    );
    disposables.push(pool);

    const status = await pool.status();
    expect(status.mode).toBe("pooled");
    expect(status.ready).toBe(true);
    expect(status.localReady).toBe(false);
    expect(status.diarizationReady).toBe(true);
    expect(status.peers?.map((p) => `${p.name}:${p.backend}:${p.ready}`)).toEqual([
      "septnesis:mlx:true",
      "electabuzz:cuda:true",
      "togepi:cuda:true",
    ]);

    // Launch 3 concurrent STT jobs: the pool spreads them across all 3 GPUs instead of piling onto 1!
    const payload = Buffer.from("pooled-audio-clip").toString("base64");
    const results = await Promise.all([
      pool.transcribe({ audioBase64: payload }),
      pool.transcribe({ audioBase64: payload }),
      pool.transcribe({ audioBase64: payload }),
    ]);

    const usedWorkers = new Set(results.map((r) => r.worker?.name));
    expect(usedWorkers.size).toBe(3);
    expect(usedWorkers).toEqual(new Set(["septnesis", "electabuzz", "togepi"]));

    // Diarization automatically prefers the diarizationReady GPU peer (septnesis).
    const diarized = await pool.transcribe({ audioBase64: payload, diarize: true });
    expect(diarized.diarized).toBe(true);
    expect(diarized.worker?.name).toBe("septnesis");
    expect(diarized.worker?.backend).toBe("mlx");
  });

  // spec: DMN-2124, DMN-2130
  test("fails over automatically when a GPU peer returns 503 or lacks HF token during diarization", async () => {
    const failingCuda = fakeWhisperServer({
      backend: "cuda",
      gpuName: "NVIDIA GeForce GTX 1060",
      diarizationReady: true,
      failDiarizeUnauthorized: true,
      label: "electabuzz",
    });
    const healthyMac = fakeWhisperServer({
      backend: "mlx",
      gpuName: "Apple Silicon (MLX)",
      diarizationReady: true,
      label: "septnesis",
    });

    const pool = new VoicePeerPool(
      {
        local: false,
        selfName: "dune",
        buddyConfigPath: false,
        peersFile: false,
        peers: [
          { name: "electabuzz", kind: "http", url: failingCuda.url },
          { name: "septnesis", kind: "http", url: healthyMac.url },
        ],
      },
      { platform: "linux", arch: "x64", env: {} },
    );
    disposables.push(pool);

    const payload = Buffer.from("failover-clip").toString("base64");

    // 503 transient outage on electabuzz fails over seamlessly to septnesis.
    failingCuda.triggerFailOnce();
    const res1 = await pool.transcribe({ audioBase64: payload });
    expect(res1.worker?.name).toBe("septnesis");

    // Diarization missing HF token on electabuzz fails over seamlessly to septnesis.
    const res2 = await pool.transcribe({ audioBase64: payload, diarize: true });
    expect(res2.diarized).toBe(true);
    expect(res2.worker?.name).toBe("septnesis");
  });
});

describe("transcribe_audio OMFP agent tool and real two-daemon peered integration", () => {
  // spec: AGT-559
  test("transcribe_audio tool resolves workspace-relative paths, reports progress, and formats speakers + worker", async () => {
    const wsDir = makeTempDir("omfp-whisper-ws-");
    mkdirSync(join(wsDir, "recordings"), { recursive: true });
    writeFileSync(join(wsDir, "recordings", "demo.mp3"), Buffer.from("mp3-data-12345"));

    const remote = fakeWhisperServer({ label: "MacBook", backend: "mlx", gpuName: "Apple Silicon (MLX)" });
    const pool = new VoicePeerPool(
      {
        local: false,
        selfName: "dune",
        buddyConfigPath: false,
        peersFile: false,
        peers: [{ name: "septnesis", kind: "http", url: remote.url }],
      },
      { platform: "linux", arch: "x64", env: {} },
    );
    disposables.push(pool);

    const tool = transcribeAudioTool(wsDir, pool);
    expect(tool.name).toBe(TRANSCRIBE_TOOL_NAME);
    expect(tool.readOnly).toBe(true);

    const updates: string[] = [];
    const output = await tool.run(
      { path: "recordings/demo.mp3", diarize: true, format: "text" },
      {
        threadId: "t1",
        toolCallId: "c1",
        signal: new AbortController().signal,
        update: (partial) => {
          const first = partial.content[0];
          if (first && first.type === "text") updates.push(first.text);
        },
      },
    );

    expect(updates[0]).toContain("Transcribing and diarizing demo.mp3");
    expect(updates.some((u) => u.includes("septnesis"))).toBe(true);
    const firstBlock = output.content[0];
    expect(firstBlock?.type).toBe("text");
    if (firstBlock?.type === "text") {
      expect(firstBlock.text).toContain("Skittish Banana: Hello from MacBook.");
      expect(firstBlock.text).toContain("Speakers (2): SPEAKER_00 -> Skittish Banana, SPEAKER_01 -> Pensive Owl");
      expect(firstBlock.text).toContain("Worker: septnesis (mlx — Apple Silicon (MLX))");
    }
    expect(output.details).toMatchObject({
      model: DEFAULT_WHISPER_MODEL,
      diarizationModel: DEFAULT_DIARIZATION_MODEL,
      diarized: true,
      worker: { name: "septnesis", transport: "http", backend: "mlx", gpuName: "Apple Silicon (MLX)" },
    });

    expect(
      formatToolOutput({
        model: DEFAULT_WHISPER_MODEL,
        diarized: false,
        format: "text",
        text: "",
        formatted: "",
        durationSeconds: 0,
        segments: [],
      }),
    ).toBe("(No speech detected in audio.)");
  });

  // spec: AGT-560
  test("transcribe_audio diarizes on its own when a worker is ready for it and says when speakers were left out", async () => {
    const wsDir = makeTempDir("omfp-whisper-auto-");
    writeFileSync(join(wsDir, "call.m4a"), Buffer.from("m4a-data"));
    const call = {
      threadId: "t1",
      toolCallId: "c1",
      signal: new AbortController().signal,
      update: () => {},
    };
    const textOf = (output: Awaited<ReturnType<ReturnType<typeof transcribeAudioTool>["run"]>>): string => {
      const first = output.content[0];
      return first?.type === "text" ? first.text : "";
    };
    const lastBody = (remote: ReturnType<typeof fakeWhisperServer>): Record<string, unknown> | undefined =>
      remote.requests.filter((r) => r.url === "/v1/transcribe").at(-1)?.body;
    const lastDiarize = (remote: ReturnType<typeof fakeWhisperServer>): unknown => lastBody(remote)?.diarize;
    const poolOver = (remote: ReturnType<typeof fakeWhisperServer>): VoicePeerPool => {
      const pool = new VoicePeerPool(
        {
          local: false,
          selfName: "dune",
          buddyConfigPath: false,
          peersFile: false,
          peers: [{ name: "septnesis", kind: "http", url: remote.url }],
        },
        { platform: "linux", arch: "x64", env: {} },
      );
      disposables.push(pool);
      return pool;
    };

    const ready = fakeWhisperServer({ label: "MacBook", diarizationReady: true });
    const readyTool = transcribeAudioTool(wsDir, poolOver(ready));
    expect(readyTool.description).toContain("nvidia/Nemotron-3-Diarization");

    // No `diarize` argument: speakers are attributed because a diarization-ready worker exists.
    const automatic = textOf(await readyTool.run({ path: "call.m4a" }, call));
    expect(lastDiarize(ready)).toBe(true);
    // Speakers are matched word by word unless the caller prefers whole Whisper segments.
    expect(lastBody(ready)?.wordLevel).toBe(true);
    expect(automatic).toContain("Skittish Banana: Hello from MacBook.");
    expect(automatic).not.toContain("Speakers were not attributed");
    await readyTool.run({ path: "call.m4a", wordLevel: false }, call);
    expect(lastBody(ready)).toMatchObject({ diarize: true, wordLevel: false });

    // `diarize: false` is honoured without comment, and needs no word timestamps.
    const plain = textOf(await readyTool.run({ path: "call.m4a", diarize: false }, call));
    expect(lastDiarize(ready)).toBe(false);
    expect(lastBody(ready)?.wordLevel).toBe(false);
    expect(plain).toContain("Transcribed 8 bytes on MacBook.");
    expect(plain).not.toContain("Speakers were not attributed");

    const unready = fakeWhisperServer({ label: "Laptop", diarizationReady: false });
    const unreadyTool = transcribeAudioTool(wsDir, poolOver(unready));

    // No `diarize` argument and no ready worker: a plain transcript that says what is missing.
    const skipped = textOf(await unreadyTool.run({ path: "call.m4a" }, call));
    expect(lastDiarize(unready)).toBe(false);
    expect(skipped).toContain("Transcribed 8 bytes on Laptop.");
    expect(skipped).toContain("Speakers were not attributed: no reachable GPU worker is ready to diarize.");

    // `diarize: true` is sent as asked, whatever the pool reported.
    await unreadyTool.run({ path: "call.m4a", diarize: true }, call);
    expect(lastDiarize(unready)).toBe(true);
  });

  // spec: DMN-2120, DMN-2122, DMN-2124, AGT-559
  test("Dune daemon (local:false) delegates chunked voice.job_* and transcribe_audio over OMFP buddy peering to GPU peer", async () => {
    // 1. Start a fake local GPU server that our "septnesis" peer daemon will own via its local managed server / subprocess.
    const dir = makeTempDir("omfp-peered-voice-");
    const fakeServerScript = join(dir, "septnesis-gpu-server.ts");
    writeFileSync(
      fakeServerScript,
      `
      import { readFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const tokenFile = args[args.indexOf("--token-file") + 1];
      const expected = readFileSync(tokenFile, "utf8").trim();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/health") {
            return Response.json({
              ok: true,
              backend: "mlx",
              gpuAvailable: true,
              gpuName: "Apple Silicon (MLX)",
              diarizationReady: true,
              activeJobs: 0,
              queueDepth: 0,
              busy: false,
            });
          }
          if (url.pathname === "/v1/transcribe") {
            if (req.headers.get("authorization") !== "Bearer " + expected) {
              return Response.json({ error: { code: "unauthorized", message: "bad token" } }, { status: 401 });
            }
            const body = await req.json();
            const size = body.path
              ? readFileSync(body.path).length
              : Buffer.from(body.audioBase64 ?? "", "base64").length;
            const diarized = body.diarize === true;
            const segments = diarized
              ? [
                  { start: 0, end: 1.5, text: "Peered " + size + " bytes.", speakerId: "SPEAKER_00", speaker: "Brave Otter" },
                  { start: 1.6, end: 3.0, text: "On septnesis GPU.", speakerId: "SPEAKER_01", speaker: "Calm Fox" },
                ]
              : [{ start: 0, end: 1.2, text: "Peered " + size + " bytes on septnesis." }];
            const speakers = diarized ? { SPEAKER_00: "Brave Otter", SPEAKER_01: "Calm Fox" } : undefined;
            const text = segments.map((s) => s.text).join(" ");
            const formatted = diarized
              ? segments.map((s) => s.speaker + ": " + s.text).join("\\n\\n")
              : text;
            return Response.json({
              model: "${DEFAULT_WHISPER_MODEL}",
              ...(diarized ? { diarizationModel: "${DEFAULT_DIARIZATION_MODEL}", speakers } : {}),
              diarized,
              format: body.format ?? "text",
              language: "en",
              durationSeconds: 3.0,
              text,
              formatted,
              segments,
            });
          }
          return new Response("not found", { status: 404 });
        },
      });
      console.log(JSON.stringify({ ready: true, url: "http://127.0.0.1:" + server.port, pid: process.pid }));
      `,
    );

    // 2. Start the GPU peer daemon ("septnesis").
    const septInit = `import { voicePlugin } from "@omfp/flavor";
export default (ctx) => {
  ctx.plugin(voicePlugin, {
    selfName: "septnesis",
    python: ${JSON.stringify(process.execPath)},
    execution: "server",
    buddyConfigPath: false,
    peersFile: false,
    __runtime: {
      platform: "darwin",
      arch: "arm64",
      serverScript: ${JSON.stringify(fakeServerScript)},
      gpu: { available: true, backend: "mlx", name: "Apple Silicon (MLX)" },
      diarizationReady: true,
    },
  });
};`;
    const septDaemon = await FlavorDaemon.start(septInit, { userHost: USER_HOST });
    daemons.push(septDaemon);

    // 3. Write buddy.json + mode-0600 peer token for the CPU-only Dune daemon pointing to septnesis.
    const peerTokenFile = join(dir, "septnesis.token");
    writeFileSync(peerTokenFile, `${septDaemon.test.daemon.token}\n`, { mode: 0o600 });
    const buddyFile = join(dir, "buddy.json");
    const httpPeerUrl = septDaemon.test.daemon.url.replace(/^ws:/, "http:").replace(/\/api\/ws$/, "");
    writeFileSync(
      buddyFile,
      JSON.stringify({
        self: { name: "dune" },
        peers: [{ name: "septnesis", url: httpPeerUrl, tokenFile: peerTokenFile }],
      }),
    );

    // 4. Start the CPU-only Dune daemon (`local: false`, small chunkBytes to exercise multi-chunk streaming!).
    const duneInit = `import { voicePlugin } from "@omfp/flavor";
export default (ctx) => {
  ctx.plugin(voicePlugin, {
    local: false,
    buddyConfigPath: ${JSON.stringify(buddyFile)},
    peersFile: false,
    chunkBytes: 65536,
    __runtime: { platform: "linux", arch: "x64" },
  });
};`;
    const duneDaemon = await FlavorDaemon.start(duneInit, { userHost: USER_HOST });
    daemons.push(duneDaemon);

    // Verify Dune's voice.status shows localReady:false and pooled ready:true via septnesis!
    const duneStatusResp = await duneDaemon.socket.request("user.call", { method: "voice.status", params: {} });
    expect(duneStatusResp.ok).toBe(true);
    if (duneStatusResp.ok) {
      const st = duneStatusResp.result as VoiceStatus;
      expect(st.mode).toBe("pooled");
      expect(st.ready).toBe(true);
      expect(st.localReady).toBe(false);
      expect(st.diarizationReady).toBe(true);
      expect(st.peers?.[0]).toMatchObject({
        name: "septnesis",
        transport: "omfp-peer",
        ready: true,
        backend: "mlx",
      });
    }

    // Loop prevention: localOnly: true on Dune must refuse local execution and NEVER forward!
    const localOnlyResp = await duneDaemon.socket.request("user.call", {
      method: "voice.status",
      params: { localOnly: true },
    });
    expect(localOnlyResp.ok).toBe(true);
    if (localOnlyResp.ok) {
      expect((localOnlyResp.result as VoiceStatus).localReady).toBe(false);
      expect((localOnlyResp.result as VoiceStatus).ready).toBe(false);
    }

    // Exercise chunked user-host voice.job_start -> voice.job_chunk -> voice.job_poll on Dune -> septnesis!
    const bigAudio = Buffer.alloc(150_000, 0x42);
    const startSnap = resultOf(
      await duneDaemon.socket.request("user.call", {
        method: "voice.job_start",
        params: { chunked: true, totalBytes: bigAudio.length, filename: "clip.wav", mimeType: "audio/wav" },
      }),
    ) as VoiceJobSnapshot;
    expect(startSnap.state).toBe("uploading");

    await duneDaemon.socket.request("user.call", {
      method: "voice.job_chunk",
      params: {
        jobId: startSnap.jobId,
        seq: 0,
        dataBase64: bigAudio.subarray(0, 75_000).toString("base64"),
        eof: false,
      },
    });
    await duneDaemon.socket.request("user.call", {
      method: "voice.job_chunk",
      params: { jobId: startSnap.jobId, seq: 1, dataBase64: bigAudio.subarray(75_000).toString("base64"), eof: true },
    });

    let pollSnap: VoiceJobSnapshot = startSnap;
    for (let i = 0; i < 20; i++) {
      pollSnap = resultOf(
        await duneDaemon.socket.request("user.call", {
          method: "voice.job_poll",
          params: { jobId: startSnap.jobId, waitMs: 1_500 },
        }),
      ) as VoiceJobSnapshot;
      if (pollSnap.state !== "running" && pollSnap.state !== "queued") break;
    }
    expect(pollSnap.state).toBe("succeeded");
    expect(pollSnap.result?.text).toBe("Peered 150000 bytes on septnesis.");
    expect(pollSnap.result?.worker?.name).toBe("septnesis");

    // Exercise workspace agent tool `transcribe_audio` on Dune delegating a >chunkBytes file with diarize: true to septnesis!
    const wsPath = duneDaemon.test.workspaces[0];
    if (!wsPath) throw new Error("missing test workspace folder");
    writeFileSync(join(wsPath, "meeting.wav"), Buffer.alloc(140_000, 0x55));

    const created = resultOf(
      await duneDaemon.socket.request("threads.create", {
        workspace: { id: duneDaemon.workspaceId },
        title: "Peered agent voice tool check",
      }),
    ) as { id: string };
    const threadId = created.id;
    resultOf(await duneDaemon.socket.request("subscribe", { topic: `thread/${threadId}` }));

    const agentCall = async (method: string, params: unknown): Promise<string> => {
      const from = duneDaemon.socket.frames.length;
      resultOf(
        await duneDaemon.socket.request("thread.prompt", {
          threadId,
          text: `call ${method} ${JSON.stringify(params)}`,
        }),
      );
      const reply = await duneDaemon.socket.next(`reply to ${method}`, (frame: ServerFrame) => {
        if (frame.type !== "event" || duneDaemon.socket.frames.indexOf(frame) < from) return false;
        const event = frame.event as {
          kind: string;
          event?: { type: string; message?: { role: string; content?: { type: string; text?: string }[] } };
        };
        return event.kind === "pi" && event.event?.type === "message_end" && event.event.message?.role === "assistant";
      });
      await duneDaemon.socket.next(`settled ${method}`, (frame: ServerFrame) => {
        if (frame.type !== "event" || duneDaemon.socket.frames.indexOf(frame) < from) return false;
        const event = frame.event as { kind: string; event?: { type: string } };
        return event.kind === "pi" && event.event?.type === "agent_settled";
      });
      const event = (reply as Extract<ServerFrame, { type: "event" }>).event as unknown as {
        event: { message: { content: { type: string; text?: string }[] } };
      };
      return event.event.message.content.map((b) => b.text ?? "").join("");
    };

    const declaredText = await agentCall(DeclaredToolMethods.declared, {});
    expect(declaredText).toContain(`"name":"${TRANSCRIBE_TOOL_NAME}"`);

    const runText = await agentCall(DeclaredToolMethods.run, {
      toolCallId: "tc-peered-1",
      name: TRANSCRIBE_TOOL_NAME,
      args: { path: "meeting.wav", diarize: true },
    });
    expect(runText).toContain("Brave Otter: Peered 140000 bytes.");
    expect(runText).toContain("Calm Fox: On septnesis GPU.");
    expect(runText).toContain("Worker: septnesis");
  });

  // spec: DMN-2121, DMN-2128, DMN-2130, DMN-2131, DMN-2132
  test("real Python whisper_mlx_worker.py enforces GPU-only execution and passes its unit suite", async () => {
    const pyTestDir = new URL(".", import.meta.url).pathname;
    const proc = Bun.spawn(["python3", "-B", "-m", "unittest", "discover", "-s", pyTestDir, "-p", "test_*.py"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
    expect(stderr).toContain("OK");
  });
});
