/** L4: `thread.retry` (`:retry`), the Retry now of a turn its provider stopped (UI-2156). */

import { afterEach, expect, test } from "bun:test";
import { act, cleanup } from "@testing-library/react";
import { GlobalCommands } from "../../src/frame/commands.tsx";
import { SELECTED_THREAD } from "../../src/sdk/index.ts";
import { thread, workspace } from "../support/fixtures.ts";
import { renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

// spec: UI-2156, PRT-750
test("`:retry` continues the selected thread's stopped turn, and is offered only while it has one", () => {
  const base = testHost();
  base.host.window.set(SELECTED_THREAD, "t1");
  const { client, host, flush } = renderWithHost(
    <GlobalCommands viewIds={[]} currentView={undefined} widgets={[]} addWidget={() => Promise.resolve(false)} />,
    base,
  );
  client.connected();
  client.index({
    workspaces: [workspace("w1")],
    threads: [thread("t1", "stopped", "w1", { retry: { kind: "busy", attempt: 0 } }), thread("t2", "fine", "w1")],
  });
  flush();
  expect(host.commands.resolve("retry")?.id).toBe("thread.retry");
  expect(host.commands.list().find(({ id }) => id === "thread.retry")?.description).toContain("not sent again");
  act(() => {
    expect(host.commands.run("thread.retry")).toBe(true);
  });
  expect(client.callsTo("thread.retry").map(({ params }) => params)).toEqual([{ threadId: "t1" }]);

  act(() => host.window.set(SELECTED_THREAD, "t2"));
  expect(host.commands.resolve("thread.retry")).toBeUndefined();
});
