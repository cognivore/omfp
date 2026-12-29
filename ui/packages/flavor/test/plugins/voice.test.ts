/**
 * Tests for `@omfp/flavor`'s opt-in Whisper MLX voice recognition & `transcribe_audio` agent tool
 * (DMN-2120..DMN-2124, AGT-556).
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
  findWhisperPython,
  formatToolOutput,
  isAppleSiliconMac,
  TRANSCRIBE_TOOL_NAME,
  transcribeAudioTool,
  VoiceBackendError,
  WhisperMlxBackend,
} from "../../src/voice/index.ts";
import { FlavorDaemon } from "./daemon.ts";

const USER_HOST = new URL("../../../daemon/src/hosts/user.ts", import.meta.url);

const tempDirs: string[] = [];
const daemons: FlavorDaemon[] = [];
const servers: ReturnType<typeof Bun.serve>[] = [];
const backends: WhisperMlxBackend[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const backend of backends.splice(0)) await backend.dispose();
  for (const server of servers.splice(0)) server.stop(true);
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Spins up a loopback fake MacBook Whisper MLX HTTP server for end-to-end plugin & tool tests. */
function fakeWhisperServer(options: { apiKey?: string } = {}) {
  const requests: { url: string; auth: string | null; body?: Record<string, unknown> }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") {
        requests.push({ url: url.pathname, auth: req.headers.get("authorization") });
        return Response.json({
          ok: true,
          platform: "darwin",
          arch: "arm64",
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
        const body = (await req.json()) as Record<string, unknown>;
        requests.push({ url: url.pathname, auth, body });
        const diarized = body.diarize === true;
        const format = typeof body.format === "string" ? body.format : "text";
        const decodedBytes = typeof body.audioBase64 === "string" ? Buffer.from(body.audioBase64, "base64").length : 0;
        const segments = diarized
          ? [
              { start: 0, end: 1.5, text: "Hello from MacBook.", speakerId: "SPEAKER_00", speaker: "Skittish Banana" },
              { start: 1.6, end: 3.1, text: "Diarization works.", speakerId: "SPEAKER_01", speaker: "Pensive Owl" },
            ]
          : [{ start: 0, end: 1.5, text: `Transcribed ${decodedBytes} bytes.` }];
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
      }
      return new Response("Not found", { status: 404 });
    },
  });
  servers.push(server);
  return { server, url: `http://127.0.0.1:${server.port}`, requests };
}

describe("WhisperMlxBackend platform enforcement and MacBook discovery", () => {
  // spec: DMN-2121
  test("enforces Apple Silicon MacBook (darwin/arm64) locally and refuses non-MacBook hosts without endpoint", async () => {
    expect(isAppleSiliconMac("darwin", "arm64")).toBe(true);
    expect(isAppleSiliconMac("darwin", "x64")).toBe(false);
    expect(isAppleSiliconMac("linux", "x64")).toBe(false);

    const linuxBackend = new WhisperMlxBackend({}, { platform: "linux", arch: "x64", env: {} });
    backends.push(linuxBackend);
    const status = await linuxBackend.status();
    expect(status).toMatchObject({
      enabled: true,
      mode: "unavailable",
      ready: false,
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
  });

  // spec: DMN-2121
  test("auto-discovers ~/whisper-mlx/.venv/bin/python3 on an Apple Silicon MacBook", async () => {
    const fakeHome = makeTempDir("omfp-whisper-home-");
    const venvBin = join(fakeHome, "whisper-mlx", ".venv", "bin");
    mkdirSync(venvBin, { recursive: true });
    const fakePy = join(venvBin, "python3");
    writeFileSync(fakePy, "#!/bin/sh\nexit 0\n");
    chmodSync(fakePy, 0o755);

    expect(findWhisperPython({}, {}, fakeHome)).toBe(fakePy);

    const macBackend = new WhisperMlxBackend({}, { platform: "darwin", arch: "arm64", home: fakeHome, env: {} });
    backends.push(macBackend);
    const status = await macBackend.status();
    expect(status).toEqual({
      enabled: true,
      mode: "local-server",
      ready: true,
      platform: "darwin",
      arch: "arm64",
      model: DEFAULT_WHISPER_MODEL,
      diarizationModel: DEFAULT_DIARIZATION_MODEL,
      python: fakePy,
    });
  });

  // spec: DMN-2123, DMN-2124
  test("remote MacBook HTTP endpoint authenticates with bearer token and uploads workspace audio bytes", async () => {
    const dir = makeTempDir("omfp-whisper-remote-");
    const audioPath = join(dir, "standup.m4a");
    writeFileSync(audioPath, Buffer.from("fake-m4a-payload-bytes"));
    const tokenFile = join(dir, "whisper.token");
    writeFileSync(tokenFile, "secret-token-xyz\n", { mode: 0o600 });

    const remote = fakeWhisperServer({ apiKey: "secret-token-xyz" });
    const backend = new WhisperMlxBackend(
      {
        endpoint: { baseUrl: remote.url, tokenFile },
        hfTokenRageveilPath: DEFAULT_HF_TOKEN_RAGEVEIL_PATH,
      },
      { platform: "linux", arch: "x64", env: {} },
    );
    backends.push(backend);

    const status = await backend.status();
    expect(status).toMatchObject({ mode: "remote", ready: true, endpoint: remote.url });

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
  test("managed local MacBook server starts lazily with 0600 token, serves requests, and cleans up on dispose", async () => {
    const dir = makeTempDir("omfp-whisper-managed-");
    const sharedDir = join(dir, "shared");
    const fakeServerScript = join(dir, "fake-server.ts");
    // A tiny Bun script speaking the same readiness line + /health + /v1/transcribe protocol as whisper_mlx_server.py.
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
          if (url.pathname === "/health") return Response.json({ ok: true });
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
      },
    );
    backends.push(manager);

    const audioFile = join(dir, "clip.wav");
    writeFileSync(audioFile, Buffer.from("RIFF1234"));

    const r1 = await manager.transcribe({ filePath: audioFile });
    expect(r1.text).toBe("from managed server path");
    expect(existsSync(join(sharedDir, "server.json"))).toBe(true);
    expect(existsSync(join(sharedDir, "server.token"))).toBe(true);

    // A workspace backend reading the same sharedDir reuses the warm server without spawning a second one.
    const workspaceReader = new WhisperMlxBackend(
      { python: bunExe, execution: "server" },
      {
        platform: "darwin",
        arch: "arm64",
        sharedDir,
        manageLocalServer: false,
        serverScript: fakeServerScript,
        env: {},
      },
    );
    backends.push(workspaceReader);
    const r2 = await workspaceReader.transcribe({ audioBase64: Buffer.from("xyz").toString("base64") });
    expect(r2.text).toBe("from managed server base64");

    await manager.dispose();
    expect(existsSync(join(sharedDir, "server.json"))).toBe(false);
    expect(existsSync(join(sharedDir, "server.token"))).toBe(false);
  });

  // spec: DMN-2123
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
      { platform: "darwin", arch: "arm64", workerScript: fakeWorker, env: {} },
    );
    backends.push(backend);
    const res = await backend.transcribe({
      audioBase64: Buffer.from("hello-whisper").toString("base64"),
      mimeType: "audio/webm",
      diarize: true,
    });
    expect(res.text).toBe("stdin bytes 13");
    expect(res.diarized).toBe(true);
  });
});

describe("transcribe_audio OMFP agent tool and daemon integration", () => {
  // spec: AGT-556
  test("transcribe_audio tool resolves workspace-relative paths, reports progress, and formats diarized speakers", async () => {
    const wsDir = makeTempDir("omfp-whisper-ws-");
    mkdirSync(join(wsDir, "recordings"), { recursive: true });
    writeFileSync(join(wsDir, "recordings", "demo.mp3"), Buffer.from("mp3-data-12345"));

    const remote = fakeWhisperServer();
    const backend = new WhisperMlxBackend({ endpoint: remote.url }, { platform: "linux", arch: "x64", env: {} });
    backends.push(backend);

    const tool = transcribeAudioTool(wsDir, backend);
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
    const firstBlock = output.content[0];
    expect(firstBlock?.type).toBe("text");
    if (firstBlock?.type === "text") {
      expect(firstBlock.text).toContain("Skittish Banana: Hello from MacBook.");
      expect(firstBlock.text).toContain("Speakers (2): SPEAKER_00 -> Skittish Banana, SPEAKER_01 -> Pensive Owl");
    }
    expect(output.details).toMatchObject({
      model: DEFAULT_WHISPER_MODEL,
      diarizationModel: DEFAULT_DIARIZATION_MODEL,
      diarized: true,
    });

    // Empty speech formatting helper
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

  // spec: DMN-2120, DMN-2122, AGT-556
  test("opting in registers voice.status, voice.transcribe in user host and transcribe_audio in workspace hosts", async () => {
    const remote = fakeWhisperServer({ apiKey: "daemon-tok" });
    const init = `import { voicePlugin } from "@omfp/flavor";
export default (ctx) => {
  ctx.plugin(voicePlugin, { endpoint: { baseUrl: ${JSON.stringify(remote.url)}, apiKey: "daemon-tok" } });
};`;
    const daemon = await FlavorDaemon.start(init, { userHost: USER_HOST });
    daemons.push(daemon);

    // User host exposes voice.status and voice.transcribe.
    const statusResp = await daemon.socket.request("user.call", { method: "voice.status", params: {} });
    expect(statusResp.ok).toBe(true);
    if (statusResp.ok) {
      expect(statusResp.result).toMatchObject({
        enabled: true,
        mode: "remote",
        ready: true,
        model: DEFAULT_WHISPER_MODEL,
      });
    }

    const badResp = await daemon.socket.request("user.call", {
      method: "voice.transcribe",
      params: { audioBase64: "" },
    });
    expect(badResp.ok).toBe(false);
    if (!badResp.ok) expect(badResp.error.code).toBe("bad_request");

    const okResp = await daemon.socket.request("user.call", {
      method: "voice.transcribe",
      params: {
        audioBase64: Buffer.from("dictated-clip").toString("base64"),
        mimeType: "audio/webm",
      },
    });
    expect(okResp.ok).toBe(true);
    if (okResp.ok) {
      expect(okResp.result).toMatchObject({
        model: DEFAULT_WHISPER_MODEL,
        text: "Transcribed 13 bytes.",
      });
    }

    // Workspace host exposes transcribe_audio tool to every thread's agent.
    const wsPath = daemon.test.workspaces[0];
    if (!wsPath) throw new Error("missing test workspace folder");
    writeFileSync(join(wsPath, "note.wav"), Buffer.from("wav-123456"));

    const created = resultOf(
      await daemon.socket.request("threads.create", {
        workspace: { id: daemon.workspaceId },
        title: "Agent voice tool check",
      }),
    ) as { id: string };
    const threadId = created.id;
    resultOf(await daemon.socket.request("subscribe", { topic: `thread/${threadId}` }));

    /** Sends a fake-host `call <method> <json>` prompt and returns the assistant text reply. */
    const agentCall = async (method: string, params: unknown): Promise<string> => {
      const from = daemon.socket.frames.length;
      resultOf(
        await daemon.socket.request("thread.prompt", { threadId, text: `call ${method} ${JSON.stringify(params)}` }),
      );
      const reply = await daemon.socket.next(`reply to ${method}`, (frame: ServerFrame) => {
        if (frame.type !== "event" || daemon.socket.frames.indexOf(frame) < from) return false;
        const event = frame.event as {
          kind: string;
          event?: { type: string; message?: { role: string; content?: { type: string; text?: string }[] } };
        };
        return event.kind === "pi" && event.event?.type === "message_end" && event.event.message?.role === "assistant";
      });
      await daemon.socket.next(`settled ${method}`, (frame: ServerFrame) => {
        if (frame.type !== "event" || daemon.socket.frames.indexOf(frame) < from) return false;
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
    expect(declaredText).toContain('"readOnly":true');

    const runText = await agentCall(DeclaredToolMethods.run, {
      toolCallId: "tc-1",
      name: TRANSCRIBE_TOOL_NAME,
      args: { path: "note.wav", diarize: true },
    });
    expect(runText).toContain("Skittish Banana: Hello from MacBook.");
    expect(runText).toContain("Pensive Owl: Diarization works.");
  });

  // spec: DMN-2121, DMN-2123
  test("real Python whisper_mlx_worker.py enforces Apple Silicon and passes its unit suite", async () => {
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
