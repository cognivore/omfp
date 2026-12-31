/**
 * L5 (real Electron on Xvfb): end-to-end verification of the Desktop native server switcher across TWO real loopback
 * OMFP daemons (UI-2163, UI-2164):
 *   - opening the native picker from the daemon page (`window.omfpServers.show()`),
 *   - discovering peers from `buddy.json` + `handoffs.json` without duplicating or leaking tokens,
 *   - live reachability probing (`up` / `down`),
 *   - adding & removing saved servers (`desktop-servers.json`, mode 0600),
 *   - switching the current window from daemon A to daemon B (moving the DMN-182 origin boundary & auth),
 *   - opening a second window on daemon A while keeping daemon B open (and offering `Focus`),
 *   - recovering cleanly from an unreachable server via the main-process recovery page.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Subprocess } from "bun";
import { type Daemon, startDaemon } from "../../../daemon/src/kernel/daemon.ts";
import { readSavedServers, savedServersFile } from "../../src/shell/servers.ts";
import {
  type Cdp,
  CdpClosed,
  cdp,
  isolated,
  LINUX,
  onVirtualDisplay,
  shellCommand,
  temporary,
  until,
  WEB,
} from "./harness.ts";

onVirtualDisplay();

interface TargetInfo {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly url: string;
  readonly webSocketDebuggerUrl: string;
}

let home: { path: string; dispose(): void };
let daemonA: Daemon;
let daemonB: Daemon;
let baseA: string;
let baseB: string;
let dataDir: string;
let devtoolsPort: number;
let shell: Subprocess;

async function listTargets(): Promise<TargetInfo[]> {
  const res = await fetch(`http://127.0.0.1:${devtoolsPort}/json/list`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`DevTools target discovery returned HTTP ${res.status}`);
  const targets: unknown = await res.json();
  if (!Array.isArray(targets)) throw new Error("Expected the DevTools target list to be an array");
  return targets.map((target): TargetInfo => {
    const { id, type, title, url, webSocketDebuggerUrl } = target ?? {};
    if (
      typeof id !== "string" ||
      !id ||
      typeof type !== "string" ||
      typeof title !== "string" ||
      typeof url !== "string" ||
      typeof webSocketDebuggerUrl !== "string"
    ) {
      throw new Error("Cannot identify a DevTools target or verify that the picker closed");
    }
    return { id, type, title, url, webSocketDebuggerUrl };
  });
}

async function openTarget(
  what: string,
  match: (t: TargetInfo) => boolean,
  timeoutMs = 30_000,
): Promise<{ target: TargetInfo; client: Cdp }> {
  const target = await until(
    what,
    async () => (await listTargets()).find((t) => t.type === "page" && match(t)),
    timeoutMs,
  );
  const client = await cdp(target.webSocketDebuggerUrl);
  return { target, client };
}

// Selecting a server closes this picker. Electron can destroy it before the click reply
// reaches DevTools. In either order require this target to disappear, then check the new UI.
async function selectServer(
  picker: Awaited<ReturnType<typeof openTarget>>,
  name: string,
  mode: "switch" | "window" = "switch",
): Promise<void> {
  try {
    await picker.client.evaluate(`(() => {
      const row = [...document.querySelectorAll(".row")].find((r) => r.dataset.name === ${JSON.stringify(name)});
      const control = ${mode === "window"} ? [...row.querySelectorAll("button")].find((b) => b.textContent === "New window") : row;
      control.click();
    })()`);
  } catch (error) {
    if (
      !(error instanceof CdpClosed) ||
      error.operation !== "Runtime.evaluate" ||
      ![1000, 1001, 1006].includes(error.code)
    ) {
      throw error;
    }
  }
  await until(
    `picker closed after choosing ${name}`,
    async () => !(await listTargets()).some((t) => t.id === picker.target.id),
  );
}

beforeAll(async () => {
  if (!LINUX) return;
  home = temporary();
  const wsA = join(home.path, "ws-a");
  const wsB = join(home.path, "ws-b");
  mkdirSync(join(wsA, "alpha-proj"), { recursive: true });
  mkdirSync(join(wsB, "beta-proj"), { recursive: true });

  daemonA = await startDaemon({
    dataDir: join(home.path, "daemon-a"),
    home: wsA,
    configDir: join(home.path, "empty-cfg-a"),
    webDir: WEB,
  });
  daemonB = await startDaemon({
    dataDir: join(home.path, "daemon-b"),
    home: wsB,
    configDir: join(home.path, "empty-cfg-b"),
    webDir: WEB,
  });
  baseA = daemonA.url.replace(/^ws:/, "http:").replace(/api\/ws$/, "");
  baseB = daemonB.url.replace(/^ws:/, "http:").replace(/api\/ws$/, "");
  // The picker really probes these aliases. Keep even the fallback requests on loopback.
  const betaAlias = new URL("beta-alias/", baseB).href;
  const gamma = new URL("gamma-handoff/", baseB).href;

  // Write Desktop's configDir (<home>/.config/omfp) with buddy.json + handoffs.json.
  const configDir = join(home.path, ".config", "omfp");
  mkdirSync(configDir, { recursive: true });
  const tokenBFile = join(configDir, "beta.token");
  writeFileSync(tokenBFile, `${daemonB.token}\n`, { mode: 0o600 });
  writeFileSync(
    join(configDir, "buddy.json"),
    JSON.stringify({
      self: { name: "AlphaBox" },
      peers: [
        {
          name: "BetaPeer",
          url: baseB,
          publicUrl: betaAlias,
          tokenFile: tokenBFile,
        },
      ],
    }),
  );
  writeFileSync(
    join(configDir, "handoffs.json"),
    JSON.stringify({
      version: 1,
      node: "AlphaBox",
      links: [
        { node: "BetaPeer", origin: betaAlias, token: "scoped-not-owner" },
        { node: "GammaHandoff", origin: gamma, token: "scoped-2" },
      ],
    }),
  );

  dataDir = join(home.path, "desktop-data");
  shell = Bun.spawn(
    shellCommand(
      ["desktop", "--connect", baseA, "--token", daemonA.token, "--data-dir", dataDir],
      ["--remote-debugging-port=0"],
      "180s",
    ),
    {
      env: isolated(home.path),
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  const active = join(dataDir, "electron", "DevToolsActivePort");
  devtoolsPort = await until(
    "DevToolsActivePort",
    () => existsSync(active) && Number(readFileSync(active, "utf8").split("\n")[0]),
    60_000,
  );
}, 120_000);

afterAll(async () => {
  shell?.kill("SIGTERM");
  await shell?.exited;
  await daemonA?.stop();
  await daemonB?.stop();
  home?.dispose();
});

// spec: UI-2163, UI-2164
test("desktop native server switcher discovers peers, switches daemons, opens new windows, and recovers from offline servers", async () => {
  if (!LINUX) return;

  // 1. Wait for main window connected to daemon A with window.omfpServers.show available.
  const mainA = await openTarget("daemon A window", (t) => t.url.startsWith(baseA));
  try {
    await until("daemon A shell ready with omfpServers", async () => {
      const state = await mainA.client.evaluate<{ ready: boolean; servers: string }>(`({
        ready: !!document.querySelector("[data-testid=view], [data-testid=welcome]") && !document.querySelector("[data-testid=connection-banner]"),
        servers: typeof window.omfpServers?.show,
      })`);
      return state.ready && state.servers === "function" ? state : false;
    });

    // 2. Ask the native shell to open the server picker from the page.
    await mainA.client.evaluate("window.omfpServers.show()");
  } finally {
    mainA.client.close();
  }

  // 3. Connect to the native picker modal window and verify discovered peers, live probe, token isolation, add/remove.
  const picker1 = await openTarget("server picker modal", (t) => t.title.includes("Switch Server"));
  try {
    const summary = await until("picker rows and live BetaPeer probe", async () => {
      const info = await picker1.client.evaluate<{
        html: string;
        rows: { name: string; text: string; status: string }[];
      }>(`({
        html: document.body.innerHTML,
        rows: [...document.querySelectorAll(".row")].map((r) => ({
          name: r.dataset.name ?? "",
          text: r.textContent ?? "",
          status: r.querySelector(".dot")?.dataset.status ?? "",
        })),
      })`);
      const beta = info.rows.find((r) => r.name === "BetaPeer");
      return beta && beta.status === "up" ? info : false;
    });

    expect(summary.rows.map((r) => r.name)).toContain("BetaPeer");
    expect(summary.rows.map((r) => r.name)).toContain("GammaHandoff");
    // No duplicate BetaPeer from handoffs.json, and NO tokens leaked into the picker DOM.
    expect(summary.rows.filter((r) => r.name === "BetaPeer")).toHaveLength(1);
    expect(summary.html).not.toContain(daemonA.token);
    expect(summary.html).not.toContain(daemonB.token);
    expect(summary.html).not.toContain("beta.token");

    // Add a saved server via the picker form, verify 0600 file persistence, then remove it.
    await picker1.client.evaluate(`(() => {
      document.getElementById("add-name").value = "DeadPeer";
      document.getElementById("add-url").value = "http://127.0.0.1:1";
      document.getElementById("add-form").requestSubmit();
    })()`);
    await until("DeadPeer appears in picker", async () => {
      return await picker1.client.evaluate<boolean>(
        `[...document.querySelectorAll(".row")].some((r) => r.dataset.name === "DeadPeer")`,
      );
    });
    expect(statSync(savedServersFile(dataDir)).mode & 0o777).toBe(0o600);

    // 4. Click BetaPeer to switch the current window from daemon A to daemon B.
    await selectServer(picker1, "BetaPeer");
  } finally {
    picker1.client.close();
  }

  // 5. Verify the window navigated to daemon B, authenticated via tokenFile, and kept desktop bridge active.
  const mainB = await openTarget("daemon B window", (t) => t.id === mainA.target.id && t.url.startsWith(baseB));
  try {
    // DevTools can list the pending URL while the renderer still serves A's document.
    const originB = new URL(baseB).origin;
    const stateB = await until("daemon B shell ready on its own origin", async () => {
      const state = await mainB.client.evaluate<{
        ready: boolean;
        servers: string;
        desktop: unknown;
        origin: string;
      }>(`({
        ready: !!document.querySelector("[data-testid=view], [data-testid=welcome]") && !document.querySelector("[data-testid=connection-banner]"),
        servers: typeof window.omfpServers?.show,
        desktop: window.omfpDesktop ?? null,
        origin: location.origin,
      })`);
      return state.origin === originB && state.ready && state.servers === "function" && state.desktop !== null
        ? state
        : false;
    });
    expect(stateB.origin).toBe(new URL(baseB).origin);

    // 6. Open picker again from daemon B and open daemon A in a NEW window.
    await mainB.client.evaluate("window.omfpServers.show()");
  } finally {
    mainB.client.close();
  }

  const picker2 = await openTarget("second server picker", (t) => t.title.includes("Switch Server"));
  try {
    await until("picker2 shows BetaPeer as Current", async () => {
      return await picker2.client.evaluate<boolean>(
        `[...document.querySelectorAll(".row")].some((r) => r.dataset.name === "BetaPeer" && r.textContent.includes("Current"))`,
      );
    });

    // Save daemon A (since process was started with --connect, add daemon A and open it in a new window).
    await picker2.client.evaluate(`(() => {
      document.getElementById("add-name").value = "AlphaSaved";
      document.getElementById("add-url").value = ${JSON.stringify(baseA)};
      document.getElementById("add-form").requestSubmit();
    })()`);
    await until("AlphaSaved added", async () => {
      return await picker2.client.evaluate<boolean>(
        `[...document.querySelectorAll(".row")].some((r) => r.dataset.name === "AlphaSaved")`,
      );
    });
    const existing = new Set((await listTargets()).map((t) => t.id));
    await selectServer(picker2, "AlphaSaved", "window");
    await until("a new daemon A window alongside the same daemon B window", async () => {
      const targets = await listTargets();
      const hasA = targets.some((t) => t.type === "page" && !existing.has(t.id) && t.url.startsWith(baseA));
      const hasB = targets.some((t) => t.type === "page" && t.id === mainB.target.id && t.url.startsWith(baseB));
      return hasA && hasB;
    });
  } finally {
    picker2.client.close();
  }

  // 7. From daemon B, open picker, verify Focus button appears for AlphaSaved, then switch to DeadPeer and verify recovery page!
  const mainB2 = await openTarget("daemon B window again", (t) => t.id === mainB.target.id && t.url.startsWith(baseB));
  try {
    await mainB2.client.evaluate("window.omfpServers.show()");
  } finally {
    mainB2.client.close();
  }

  const picker3 = await openTarget("third server picker", (t) => t.title.includes("Switch Server"));
  try {
    await until("Focus button shown for already-open AlphaSaved", async () => {
      return await picker3.client.evaluate<boolean>(`(() => {
        const row = [...document.querySelectorAll(".row")].find((r) => r.dataset.name === "AlphaSaved");
        return [...(row?.querySelectorAll("button") ?? [])].some((b) => b.textContent === "Focus");
      })()`);
    });
    // Switch daemon B window to DeadPeer (unreachable port 1) to exercise the recovery page.
    await selectServer(picker3, "DeadPeer");
  } finally {
    picker3.client.close();
  }

  const recovery = await openTarget(
    "server unavailable recovery page",
    (t) => t.id === mainB.target.id && t.title.includes("unavailable"),
  );
  try {
    const hasCard = await until(
      "recovery page rendered with omfpRecovery",
      async () => {
        return await recovery.client.evaluate<boolean>(
          `!!document.querySelector("[data-testid=server-unavailable]") && typeof window.omfpRecovery?.servers === "function"`,
        );
      },
      10_000,
    );
    expect(hasCard).toBe(true);
    // Clicking "Switch server…" on the recovery page reopens the native server picker!
    await recovery.client.evaluate(`document.getElementById("btn-servers")?.click()`);
  } finally {
    recovery.client.close();
  }

  const picker4 = await openTarget("picker reopened from recovery page", (t) => t.title.includes("Switch Server"));
  try {
    const remove = '[data-name="AlphaSaved"] button.danger';
    await until("saved server can be removed after recovery", () =>
      picker4.client.evaluate<boolean>(`!!document.querySelector(${JSON.stringify(remove)})`),
    );
    await picker4.client.evaluate(`document.querySelector(${JSON.stringify(remove)}).click()`);
    await until("only the selected server was removed", () => {
      const remaining = readSavedServers(dataDir);
      return remaining.length === 1 && remaining[0]?.name === "DeadPeer";
    });
  } finally {
    picker4.client.close();
  }
}, 120_000);
