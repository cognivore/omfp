/** L4: moving a thread to another workspace (UI-2173): `:move`, its picker, a thread's menu and the header's `⋯`. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ERRORS, SELECTED_THREAD, SUCCESSES } from "../../src/sdk/index.ts";
import { BUILTIN_WIDGETS } from "../../src/view/registry.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { Frame } from "../support/flavor-frame.tsx";
import { renderWithHost, testHost } from "../support/host.tsx";
import { installResizeObserver, resize } from "../support/resize.ts";

let restore = () => {};
beforeEach(() => {
  restore = installResizeObserver();
});
afterEach(() => {
  cleanup();
  restore();
});

function setup(names: readonly string[] = ["Alpha", "Beta", "Baduk for all"]) {
  const base = testHost(undefined, { importer: () => new Promise<unknown>(() => {}) });
  base.client.answers.set("widgets.report", () => ({}));
  base.client.answers.set("threads.reorder", () => ({}));
  const t = renderWithHost(<Frame registry={BUILTIN_WIDGETS} now={() => 0} />, base);
  t.client.connected();
  t.client.index({
    workspaces: names.map((name, position) => ({ ...workspace(`w${position + 1}`), name, position })),
    threads: [
      thread("t1", "Cart", "w1", { position: 0 }),
      thread("t2", "Plan", "w1", { position: 1 }),
      ...(names.length > 1
        ? [thread("t3", "Late", "w2", { position: 1 }), thread("t4", "First", "w2", { position: 0 })]
        : []),
    ],
  });
  act(() => t.host.window.set(SELECTED_THREAD, "t1"));
  t.client.thread("t1", []);
  t.client.views("w1", {});
  t.flush();
  resize(screen.getByTestId("app"), 1360);
  const moves = () => t.client.callsTo("threads.reorder").map((call) => call.params);
  return { ...t, moves, user: userEvent.setup() };
}
const options = () => screen.getAllByTestId("move-to-workspace");

// spec: UI-2173
test(":move puts the selected thread on top of the workspace named, spaces and any letter case included", async () => {
  const t = setup();
  expect(t.host.commands.resolve("move")?.args?.([])).toEqual(["Beta", "Baduk for all"]);
  act(() => void t.host.commands.run("move", ["beta"]));
  await waitFor(() => expect(t.host.window.get(SUCCESSES).map(({ text }) => text)).toEqual(["Moved Cart to Beta"]));
  act(() => void t.host.commands.run("move", ["Baduk", "for", "all"]));
  await waitFor(() => expect(t.moves()).toHaveLength(2));
  expect(t.moves()).toEqual([
    { threadId: "t1", workspaceId: "w2", beforeId: "t4" },
    { threadId: "t1", workspaceId: "w3" },
  ]);
  act(() => void t.host.commands.run("move", ["Gamma"]));
  expect(t.host.window.get(ERRORS).map(({ text }) => text)).toEqual(["There is no other workspace “Gamma”"]);
  expect(t.moves()).toHaveLength(2);
});

// spec: UI-2173
test("the picker lists the other workspaces, moves the thread its menu named and does nothing on Cancel", async () => {
  const t = setup();
  act(() => void t.host.commands.run("move"));
  expect(options().map((option) => option.textContent)).toEqual(["Beta", "Baduk for all"]);
  await t.user.click(screen.getByTestId("cancel-move-thread"));
  await waitFor(() => expect(screen.queryByTestId("move-thread-dialog")).toBeNull());
  expect(t.moves()).toEqual([]);

  act(() => void t.host.commands.run("thread.move", ["t2"]));
  expect(screen.getByTestId("move-thread-dialog").textContent).toContain("Plan");
  await t.user.click(options()[1] as HTMLElement);
  await waitFor(() => expect(t.moves()).toEqual([{ threadId: "t2", workspaceId: "w3" }]));
  expect(t.host.window.get(SELECTED_THREAD)).toBe("t1");

  await t.user.click(screen.getByTestId("header-more"));
  await t.user.click(screen.getByTestId("move-thread"));
  await waitFor(() => expect(screen.getByTestId("move-thread-dialog").textContent).toContain("Cart"));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(screen.queryByTestId("move-thread-dialog")).toBeNull());
});

// spec: UI-2173
test("with a single workspace nothing offers a move", async () => {
  const t = setup(["Alpha"]);
  expect(t.host.commands.resolve("move")).toBeUndefined();
  await t.user.click(screen.getByTestId("header-more"));
  expect(screen.queryByTestId("move-thread")).toBeNull();
});
