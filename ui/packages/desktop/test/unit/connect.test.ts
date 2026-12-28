/** CLI unit tests for `omfp connect` (DMN-2095, DMN-2096, PRT-747). */
import { describe, expect, test } from "bun:test";
import type { ConnectorCatalog } from "@omfp/protocol";
import { connectCommand } from "../../src/connect.ts";

function fakeDaemon(handler: (method: string, params: unknown) => unknown) {
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (new URL(req.url).pathname === "/api/ws" && server.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as { id: string; method: string; params: unknown };
        if (frame.method === "system.hello") {
          ws.send(JSON.stringify({ type: "response", id: frame.id, ok: true, result: { protocol: 1, methods: [] } }));
          return;
        }
        try {
          const result = handler(frame.method, frame.params);
          ws.send(JSON.stringify({ type: "response", id: frame.id, ok: true, result }));
        } catch (error) {
          ws.send(
            JSON.stringify({
              type: "response",
              id: frame.id,
              ok: false,
              error: { code: "conflict", message: error instanceof Error ? error.message : String(error) },
            }),
          );
        }
      },
    },
  });
}

const SAMPLE: ConnectorCatalog = {
  connectors: [
    {
      kind: "claude",
      name: "Claude Code",
      installed: true,
      ready: true,
      connected: true,
      profileIds: ["Claude-YOLO"],
      version: "2.1.358",
      missing: [],
    },
    {
      kind: "codex",
      name: "Codex",
      installed: true,
      ready: true,
      connected: true,
      profileIds: ["Codex-YOLO"],
      version: "0.149.0",
      outdated: true,
      outdatedHint: "Codex 0.149.0 is older than 0.180.0 and hides newer models.",
      missing: [],
    },
    {
      kind: "antigravity",
      name: "Antigravity",
      installed: false,
      ready: false,
      connected: false,
      profileIds: [],
      missing: ["cli"],
      setupHint: "Install agy.",
    },
  ],
};

function capture() {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
      env: {},
    },
    out: () => out,
    err: () => err,
  };
}

describe("omfp connect", () => {
  // spec: PRT-747, DMN-2095, DMN-2096
  test("prints connector status with outdated warnings and calls harnesses.connect with selected access", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const server = fakeDaemon((method, params) => {
      calls.push({ method, params });
      return SAMPLE;
    });
    const url = `http://127.0.0.1:${server.port}`;
    try {
      const status = capture();
      expect(await connectCommand(["--status", "--connect", url, "--token", "tok"], status.io)).toBe(0);
      expect(calls[0]).toEqual({ method: "harnesses.connectors", params: {} });
      expect(status.out()).toContain("Claude Code (2.1.358): connected [Claude-YOLO]");
      expect(status.out()).toContain("Codex (0.149.0): connected [Codex-YOLO] — OUTDATED");
      expect(status.out()).toContain("0.180.0");
      expect(status.out()).toContain("Antigravity: missing cli");

      const connect = capture();
      expect(
        await connectCommand(["codex", "--supervised", "--json", "--connect", url, "--token", "tok"], connect.io),
      ).toBe(0);
      expect(calls[1]).toEqual({ method: "harnesses.connect", params: { kind: "codex", access: "supervised" } });
      expect(JSON.parse(connect.out())).toEqual(SAMPLE);
    } finally {
      server.stop(true);
    }
  });

  // spec: PRT-747
  test("validates flags and reports help and daemon errors with proper exit codes", async () => {
    const help = capture();
    expect(await connectCommand(["--help"], help.io)).toBe(0);
    expect(help.out()).toContain("usage: omfp connect");

    const conflict = capture();
    expect(await connectCommand(["--full", "--supervised"], conflict.io)).toBe(2);
    expect(conflict.err()).toContain("choose either --full or --supervised");

    const bad = capture();
    expect(await connectCommand(["bogus"], bad.io)).toBe(2);
    expect(bad.err()).toContain("invalid connector");

    const server = fakeDaemon(() => {
      throw new Error("Codex is not ready to connect.");
    });
    try {
      const fail = capture();
      expect(
        await connectCommand(["codex", "--connect", `http://127.0.0.1:${server.port}`, "--token", "tok"], fail.io),
      ).toBe(1);
      expect(fail.err()).toContain("not ready");
    } finally {
      server.stop(true);
    }
  });
});
