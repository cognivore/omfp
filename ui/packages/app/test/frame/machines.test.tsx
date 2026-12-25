/** UI-1890..UI-1893. Which machine a window is on, the list of the others, and the way back. */
import { afterEach, expect, test } from "bun:test";
import type { Machine } from "@omfp/protocol";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { browserPlace, Machines } from "../../src/frame/machines.tsx";
import { ConnectionBanner } from "../../src/frame/status.tsx";
import { keepDrafts, restoreDrafts } from "../../src/frame/updates.ts";
import { draftKey, EMPTY_DRAFT, ERRORS, MACHINES, machineOf, machineStorage, onMachine } from "../../src/sdk/index.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

const DUNE: Machine = {
  name: "Dune",
  origin: "http://127.0.0.1:7421",
  state: "ready",
  accounts: [{ id: "Claude-YOLO", kind: "claude", account: "local", access: "full" }],
};

function memory() {
  const kept = new Map<string, string>();
  return {
    kept,
    storage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
  };
}

function showing(machines: readonly Machine[], machine?: string, keep: () => void = () => {}) {
  const base = testHost();
  const opened: string[] = [];
  const place = browserPlace({ machine, keep, location: { assign: (url) => void opened.push(String(url)) } });
  let list = machines;
  base.client.answers.set("machines.list", () => ({ machines: list }));
  base.client.answers.set("machines.add", () => {
    list = [DUNE];
    return {};
  });
  const shown = renderWithHost(
    <>
      <ConnectionBanner place={place} />
      <Machines place={place} />
    </>,
    base,
  );
  act(() => shown.client.connected());
  shown.flush();
  return { ...shown, opened, user: userEvent.setup() };
}

// spec: UI-1890
test("the address names the machine, and links and stored state stay on it", () => {
  expect(machineOf("")).toBeUndefined();
  expect(machineOf("?machine=")).toBeUndefined();
  expect(machineOf("?full=1&machine=Dune")).toBe("Dune");
  expect(onMachine("/#thread=t1", undefined)).toBe("/#thread=t1");
  expect(onMachine("/app/w/v?full=1#thread=t1", "Dune")).toBe("/app/w/v?full=1&machine=Dune#thread=t1");
  const { storage, kept } = memory();
  const there = machineStorage(storage, "Dune");
  machineStorage(storage, undefined).setItem("omfp.openFiles", "home");
  expect(there.getItem("omfp.openFiles")).toBeNull();
  there.setItem("omfp.openFiles", "dune");
  there.setItem("omfp.colorScheme", '"dark"');
  expect(storage.getItem("omfp.openFiles")).toBe("home");
  expect(storage.getItem("omfp.colorScheme")).toBe('"dark"');
  there.removeItem("omfp.openFiles");
  expect([...kept.keys()]).toEqual(["omfp.openFiles", "omfp.colorScheme"]);
});

// spec: UI-1891, UI-1892
test("a first computer is added by its link, shows its accounts and opens", async () => {
  const t = showing([]);
  act(() => t.host.window.set(MACHINES, true));
  await t.user.type(await screen.findByTestId("machine-name"), "Dune");
  const field = screen.getByTestId("machine-link") as HTMLInputElement;
  expect(field.type).toBe("password");
  await t.user.type(field, "http://127.0.0.1:7421/#token=k");
  await t.user.click(screen.getByTestId("machine-add"));
  expect(t.client.callsTo("machines.add").map(({ params }) => params)).toEqual([
    { name: "Dune", link: "http://127.0.0.1:7421/#token=k" },
  ]);
  expect((await screen.findByTestId("machine-account")).textContent).toBe("Claude-YOLO · full access");
  expect(screen.queryByTestId("machine-link")).toBeNull();
  await t.user.click(screen.getByTestId("machine-open"));
  expect(t.opened).toEqual(["/?machine=Dune"]);
});

// spec: UI-1891
test("a machine that is away says why and cannot be opened", async () => {
  const t = showing([{ ...DUNE, state: "refused", accounts: [] }]);
  act(() => t.host.window.set(MACHINES, true));
  expect((await screen.findByTestId("machine-problem")).textContent).toContain("no longer accepts the saved link");
  expect((screen.getByTestId("machine-open") as HTMLButtonElement).disabled).toBe(true);
});

// spec: UI-1892
test("a refused link says why and keeps what was typed", async () => {
  const t = showing([]);
  t.client.answers.delete("machines.add");
  act(() => t.host.window.set(MACHINES, true));
  await t.user.type(await screen.findByTestId("machine-name"), "Dune");
  await t.user.type(screen.getByTestId("machine-link"), "nonsense");
  await t.user.click(screen.getByTestId("machine-add"));
  await act(async () => t.client.callsTo("machines.add")[0]?.reject(new Error("This is no sign-in link")));
  await waitFor(() => expect(screen.getByTestId("machines-failed").textContent).toContain("no sign-in link"));
  expect((screen.getByTestId("machine-name") as HTMLInputElement).value).toBe("Dune");
});

// spec: UI-1893
test("on a machine that went away the window names it, says why and leads back", async () => {
  const t = showing([DUNE], "Dune");
  act(() => {
    t.client.model.setConnection({ kind: "reconnecting", attempt: 1, retryInMs: 500, error: "Dune does not answer" });
    t.client.notify();
  });
  t.flush();
  expect(screen.getByTestId("connection-banner").textContent).toContain("Dune does not answer");
  await t.user.click(screen.getByTestId("connection-home"));
  expect(t.opened).toEqual(["/"]);
});

// spec: UI-1893
test("moving keeps an unsent draft for the way back, and stays when it does not fit", () => {
  const { storage } = memory();
  const typed = testHost().host;
  typed.window.set(draftKey("t1"), { ...EMPTY_DRAFT, text: "half a thought" });
  keepDrafts(typed, machineStorage(storage, undefined));
  const there = testHost().host;
  restoreDrafts(there, machineStorage(storage, "Dune"));
  expect(there.window.get(draftKey("t1"))?.text ?? "").toBe("");
  const back = testHost().host;
  restoreDrafts(back, machineStorage(storage, undefined));
  expect(back.window.get(draftKey("t1"))?.text).toBe("half a thought");

  const t = showing([DUNE], "Dune", () => {
    throw new DOMException("full", "QuotaExceededError");
  });
  act(() => void t.host.commands.run("machines.home"));
  expect(t.opened).toEqual([]);
  expect(t.host.window.get(ERRORS).map(({ text }) => text)).toEqual([expect.stringContaining("too large to keep")]);
});
