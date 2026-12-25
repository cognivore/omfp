/** UI-2010..UI-2013. Which server a window is on, the list of the others, and the way back. */
import { afterEach, expect, test } from "bun:test";
import type { Server } from "@omfp/protocol";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { browserPlace, Servers } from "../../src/frame/servers.tsx";
import { ConnectionBanner } from "../../src/frame/status.tsx";
import { keepDrafts, restoreDrafts } from "../../src/frame/updates.ts";
import { draftKey, EMPTY_DRAFT, ERRORS, onServer, SERVERS, serverOf, serverStorage } from "../../src/sdk/index.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

const DUNE: Server = {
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

function showing(servers: readonly Server[], server?: string, keep: () => void = () => {}) {
  const base = testHost();
  const opened: string[] = [];
  const place = browserPlace({
    server,
    keep,
    reach: () => ({ call: base.client.call.bind(base.client), close: () => {} }),
    location: { assign: (url) => void opened.push(String(url)) },
  });
  let list = servers;
  base.client.answers.set("servers.list", () => ({ servers: list }));
  base.client.answers.set("servers.add", () => {
    list = [DUNE];
    return { name: "Dune" };
  });
  const shown = renderWithHost(
    <>
      <ConnectionBanner place={place} />
      <Servers place={place} />
    </>,
    base,
  );
  act(() => shown.client.connected());
  shown.flush();
  return { ...shown, opened, user: userEvent.setup() };
}

// spec: UI-2010
test("the address names the server, and links and stored state stay on it", () => {
  expect(serverOf("")).toBeUndefined();
  expect(serverOf("?server=")).toBeUndefined();
  expect(serverOf("?full=1&server=Dune")).toBe("Dune");
  expect(onServer("/#thread=t1", undefined)).toBe("/#thread=t1");
  expect(onServer("/app/w/v?full=1#thread=t1", "Dune")).toBe("/app/w/v?full=1&server=Dune#thread=t1");
  const { storage, kept } = memory();
  const there = serverStorage(storage, "Dune");
  serverStorage(storage, undefined).setItem("omfp.openFiles", "home");
  expect(there.getItem("omfp.openFiles")).toBeNull();
  there.setItem("omfp.openFiles", "dune");
  there.setItem("omfp.colorScheme", '"dark"');
  expect(storage.getItem("omfp.openFiles")).toBe("home");
  expect(storage.getItem("omfp.colorScheme")).toBe('"dark"');
  there.removeItem("omfp.openFiles");
  expect([...kept.keys()]).toEqual(["omfp.openFiles", "omfp.colorScheme"]);
});

// spec: UI-2011, UI-2012
test("a first computer is added by its link, shows its accounts and opens", async () => {
  const t = showing([]);
  act(() => t.host.window.set(SERVERS, true));
  await screen.findByTestId("server-link");
  const field = screen.getByTestId("server-link") as HTMLInputElement;
  expect(field.type).toBe("password");
  await t.user.type(field, "http://127.0.0.1:7421/#pair=k");
  await t.user.click(screen.getByTestId("server-add"));
  expect(t.client.callsTo("servers.add").map(({ params }) => params)).toEqual([
    { link: "http://127.0.0.1:7421/#pair=k" },
  ]);
  expect((await screen.findByTestId("server-account")).textContent).toBe("Claude-YOLO · full access");
  expect(screen.queryByTestId("server-link")).toBeNull();
  await t.user.click(screen.getByTestId("server-open"));
  expect(t.opened).toEqual(["/?server=Dune"]);
});

// spec: UI-2011
test("a server that is away says why and cannot be opened", async () => {
  const t = showing([{ ...DUNE, state: "refused", accounts: [] }]);
  act(() => t.host.window.set(SERVERS, true));
  expect((await screen.findByTestId("server-problem")).textContent).toContain("no longer lets this omfp in");
  expect((screen.getByTestId("server-open") as HTMLButtonElement).disabled).toBe(true);
});

// spec: UI-2012
test("a refused link says why and keeps what was typed", async () => {
  const t = showing([]);
  t.client.answers.delete("servers.add");
  act(() => t.host.window.set(SERVERS, true));
  await screen.findByTestId("server-link");
  await t.user.type(screen.getByTestId("server-link"), "nonsense");
  await t.user.click(screen.getByTestId("server-add"));
  await act(async () => t.client.callsTo("servers.add")[0]?.reject(new Error("This is no pairing link")));
  await waitFor(() => expect(screen.getByTestId("servers-failed").textContent).toContain("no pairing link"));
  expect((screen.getByTestId("server-link") as HTMLInputElement).value).toBe("nonsense");
});

// spec: UI-2012
test("removing a server that does not answer says that its key is still there", async () => {
  const t = showing([DUNE]);
  t.client.answers.set("servers.remove", () => ({ keyRemoved: false }));
  act(() => t.host.window.set(SERVERS, true));
  await t.user.click(await screen.findByTestId("server-remove"));
  expect((await screen.findByTestId("servers-failed")).textContent).toContain("still lists this omfp");
});

// spec: UI-2013
test("on a server that went away the window names it, says why and leads back", async () => {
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

// spec: UI-2013
test("moving keeps an unsent draft for the way back, and stays when it does not fit", () => {
  const { storage } = memory();
  const typed = testHost().host;
  typed.window.set(draftKey("t1"), { ...EMPTY_DRAFT, text: "half a thought" });
  keepDrafts(typed, serverStorage(storage, undefined));
  const there = testHost().host;
  restoreDrafts(there, serverStorage(storage, "Dune"));
  expect(there.window.get(draftKey("t1"))?.text ?? "").toBe("");
  const back = testHost().host;
  restoreDrafts(back, serverStorage(storage, undefined));
  expect(back.window.get(draftKey("t1"))?.text).toBe("half a thought");

  const t = showing([DUNE], "Dune", () => {
    throw new DOMException("full", "QuotaExceededError");
  });
  act(() => void t.host.commands.run("servers.home"));
  expect(t.opened).toEqual([]);
  expect(t.host.window.get(ERRORS).map(({ text }) => text)).toEqual([expect.stringContaining("too large to keep")]);
});
