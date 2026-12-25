/** UI-2020..UI-2022. Starting one task on several servers, and what each says of it. */
import { afterEach, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import type { HarnessOption, Server } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Place } from "../../src/frame/servers.tsx";
import { Spread } from "../../src/frame/spread.tsx";
import { SPREAD } from "../../src/sdk/index.ts";
import { accountsOf, likelyProject } from "../../src/sdk/spread.ts";
import { FakeClient, renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

const option = (id: string, access: "full" | "supervised", digit: string): HarnessOption => ({
  identity: {
    id,
    node: "far",
    kind: "claude",
    account: "own",
    access,
    tools: "native",
    checksLogin: false,
  } as HarnessOption["identity"],
  offer: digit.repeat(64),
});
const server = (name: string, state: Server["state"] = "ready"): Server => ({
  name,
  origin: `https://${name}.example`,
  state,
  accounts: [],
});

function showing(names: readonly Server[], projects: readonly string[] = ["atlas"]) {
  const base = testHost();
  base.client.answers.set("servers.list", () => ({ servers: names }));
  const far = new Map<string, FakeClient>();
  const closed: string[] = [];
  const opened: unknown[] = [];
  const place: Place = {
    server: undefined,
    go: (_host, name, thread) => void opened.push([name, thread]),
    reach: (name = "") => {
      const client = far.get(name) ?? new FakeClient();
      far.set(name, client);
      client.answers.set("workspaces.list", () => ({ workspaces: projects.map((id) => ({ id, name: id })) }));
      client.answers.set("harnesses.list", () => ({
        profiles: [option("Careful", "supervised", "a"), option("Bold", "full", "b")],
      }));
      return { call: client.call.bind(client) as never, close: () => void closed.push(name) };
    },
  };
  const shown = renderWithHost(<Spread place={place} />, base);
  act(() => shown.client.connected());
  shown.flush();
  act(() => shown.host.window.set(SPREAD, {}));
  const box = async (name: string) =>
    waitFor(() => {
      const found = screen.getAllByTestId("spread-server").find((el) => el.dataset.server === name);
      if (found === undefined) throw new Error(`no ${name}`);
      return within(found);
    });
  return { ...shown, far, closed, opened, box, user: userEvent.setup() };
}
const start = () => screen.getByTestId("spread-start") as HTMLButtonElement;

// spec: UI-2021
test("the project is chosen for the user only where it is plain, and full access comes first", async () => {
  const projects = [
    { id: "1", name: "Atlas" },
    { id: "2", name: "other" },
  ];
  expect(likelyProject(projects, "atlas")?.id).toBe("1");
  expect(likelyProject(projects, "gone")).toBeUndefined();
  expect(likelyProject(projects.slice(1), "gone")?.id).toBe("2");
  expect(likelyProject([...projects, { id: "3", name: "atlas" }], "atlas")).toBeUndefined();
  const call = () => Promise.resolve({ profiles: [option("Careful", "supervised", "a"), option("Bold", "full", "b")] });
  expect((await accountsOf({ call: call as never }, "1")).map(({ identity }) => identity.id)).toEqual([
    "Bold",
    "Careful",
  ]);
});

// spec: UI-2021
test("a server with several projects does not start until one is chosen", async () => {
  const t = showing([server("dune")], ["one", "two"]);
  const dune = await t.box("dune");
  await t.user.click(dune.getByRole("checkbox"));
  await dune.findByTestId("spread-project");
  await t.user.type(screen.getByTestId("spread-prompt"), "go");
  expect(start().disabled).toBe(true);
});

// spec: UI-2020, UI-2022
test("each server answers for itself, and only one that failed is asked again", async () => {
  const t = showing([server("dune"), server("arrakis"), server("caladan"), server("gone", "unreachable")]);
  for (const name of ["dune", "arrakis", "caladan"]) {
    const row = await t.box(name);
    await t.user.click(row.getByRole("checkbox"));
    await row.findByTestId("spread-account");
  }
  expect(((await t.box("gone")).getByRole("checkbox") as HTMLInputElement).disabled).toBe(true);
  await t.user.type(screen.getByTestId("spread-prompt"), "build");
  await waitFor(() => expect(start().textContent).toContain("3 servers"));
  await t.user.click(start());
  const asked = (name: string) => t.far.get(name)?.callsTo("harnesses.create") ?? [];
  await waitFor(() => expect(asked("caladan")).toHaveLength(1));
  expect(asked("dune")[0]?.params).toEqual({
    workspaceId: "atlas",
    offer: "b".repeat(64),
    access: "full",
    prompt: "build",
  });
  await act(async () => {
    asked("dune")[0]?.resolve({ id: "t9" });
    asked("arrakis")[0]?.reject(
      new CallError({ kind: "daemon", error: { code: "conflict", message: "This account changed" } }),
    );
    asked("caladan")[0]?.reject(new CallError({ kind: "connection_lost" }));
  });
  await (await t.box("dune")).findByTestId("spread-started");
  expect((await t.box("arrakis")).getByTestId("spread-failed").textContent).toContain("This account changed");
  expect((await t.box("caladan")).getByRole("alert").textContent).toContain("may be running");

  await t.user.click(start());
  await waitFor(() => expect(asked("arrakis")).toHaveLength(2));
  expect(asked("dune")).toHaveLength(1);
  expect(asked("caladan")).toHaveLength(1);
  await act(async () => asked("arrakis")[1]?.resolve({ id: "t10" }));
  await t.user.click((await t.box("dune")).getByTestId("spread-open"));
  expect(t.opened).toEqual([["dune", "t9"]]);
  act(() => t.host.window.set(SPREAD, undefined));
  expect(t.closed.sort()).toEqual(["arrakis", "caladan", "dune"]);
});
