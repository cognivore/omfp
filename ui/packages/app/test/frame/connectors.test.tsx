/** L4: T3-style blessed native connectors dialog (`:connect`, UI-2134) and switcher integration. */

import { afterEach, describe, expect, test } from "bun:test";
import type { ConnectorCatalog } from "@omfp/protocol";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Frame } from "../../src/frame/frame.tsx";
import { DRAFT_THREAD, requestConnect, threadActions, type WidgetComponent } from "../../src/sdk/index.ts";
import type { WidgetRegistry } from "../../src/view/resolve.ts";
import { ComposerWidget } from "../../src/widgets/chat/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { ManualTimers, renderWithHost, testHost } from "../support/host.tsx";
import { openSwitcher } from "../support/switcher.ts";

afterEach(() => {
  cleanup();
  document.head.innerHTML = "";
});

const stub =
  (name: string): WidgetComponent =>
  () => <p>{name}</p>;

const registry: WidgetRegistry = new Map<string, WidgetComponent>([
  ["omfp:header", stub("header")],
  ["omfp:chat", () => <ComposerWidget />],
  ["omfp:workspace", stub("workspace")],
  ["omfp:changes", stub("changes")],
  ["omfp:background", stub("background")],
]);

const INITIAL_CATALOG: ConnectorCatalog = {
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
      connected: false,
      profileIds: [],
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

describe("blessed native connectors (UI-2134)", () => {
  // spec: UI-2134
  test(":connect shows status, stale-CLI warning, one-click connect and refreshes the switcher", async () => {
    const base = testHost(undefined, {
      importer: () => new Promise<unknown>(() => {}),
      reportTimers: new ManualTimers(),
      noticeTimers: new ManualTimers(),
    });
    let currentCatalog = INITIAL_CATALOG;
    base.client.answers.set("widgets.report", () => ({}));
    base.client.answers.set("harnesses.list", () => ({ profiles: [] }));
    base.client.answers.set("harnesses.connectors", () => currentCatalog);
    base.client.answers.set("harnesses.connect", (params) => {
      const req = params as { kind: string; access?: string };
      currentCatalog = {
        connectors: currentCatalog.connectors.map((c) =>
          req.kind === "all" || c.kind === req.kind ? { ...c, connected: true, profileIds: [`${c.name}-YOLO`] } : c,
        ),
      };
      return currentCatalog;
    });

    const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")], threads: [thread("t1", "chat", "w1")], models: 0 });
    test.flush();
    const user = userEvent.setup();

    // Welcome screen offers Connect Claude Code, Codex or Antigravity directly.
    await user.click(screen.getByTestId("welcome-connect"));
    await screen.findByTestId("connectors-list");
    expect(screen.getByTestId("connector-outdated-codex").textContent).toContain("Update recommended");
    expect(screen.getByTestId("connector-codex").textContent).toContain("0.180.0");

    // Switch access mode to Supervised and connect Codex in one click.
    await user.click(screen.getByTestId("connectors-access-supervised"));
    await user.click(screen.getByTestId("connector-connect-codex"));
    await waitFor(() => expect(screen.queryAllByTestId("connector-connected-codex")).toHaveLength(1));
    expect(base.client.callsTo("harnesses.connect").map((c) => c.params)).toEqual([
      { kind: "codex", access: "supervised" },
    ]);

    // Secondary Pi login button closes connectors and opens the Pi provider picker.
    base.client.answers.set("auth.providers", () => ({ providers: [] }));
    await user.click(screen.getByTestId("connectors-pi-login"));
    await screen.findByTestId("login-picker");
  });

  // spec: UI-2134
  test("draft switcher opens Connectors and re-reads harnesses.list after connecting", async () => {
    const base = testHost(undefined, {
      importer: () => new Promise<unknown>(() => {}),
      reportTimers: new ManualTimers(),
      noticeTimers: new ManualTimers(),
    });
    base.client.answers.set("widgets.report", () => ({}));
    base.client.answers.set("harnesses.list", () => ({ profiles: [] }));
    base.client.answers.set("harnesses.connectors", () => INITIAL_CATALOG);
    base.client.answers.set("harnesses.connect", () => ({
      connectors: INITIAL_CATALOG.connectors.map((c) => (c.ready ? { ...c, connected: true } : c)),
    }));
    const test = renderWithHost(<Frame registry={registry} now={() => 0} />, base);
    test.client.connected();
    test.client.index({ workspaces: [workspace("w1")], threads: [] });
    test.flush();
    act(() => threadActions(test.host).openDraft("w1"));
    const user = userEvent.setup();

    await openSwitcher(user);
    const listCountBefore = base.client.callsTo("harnesses.list").length;
    await user.click(screen.getByTestId("connect-harnesses"));
    await screen.findByTestId("connectors-connect-all");
    await user.click(screen.getByTestId("connectors-connect-all"));
    await waitFor(() => expect(base.client.callsTo("harnesses.list").length).toBeGreaterThan(listCountBefore));
    expect(base.host.window.get(DRAFT_THREAD)).toEqual({ workspaceId: "w1" });

    // Programmatic `:connect` command also opens the dialog.
    act(() => requestConnect(test.host));
    await screen.findByTestId("connectors-dialog");
  });
});
