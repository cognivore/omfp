/** DMN-1370, DMN-1734, DMN-1801. Run the daemon entry point on a test
 * home. Only the child created here can be killed by this fixture. */
import { join } from "node:path";
import { client, type TestDaemonPaths, within } from "./support.ts";

async function announcement(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    const decoder = new TextDecoder();
    let line = "";
    while (line.length < 4096) {
      const { done, value } = await reader.read();
      if (done) break;
      line += decoder.decode(value, { stream: true });
      if (!line.includes("\n")) continue;
      const [, url, token] = /^(ws:\/\/127\.0\.0\.1:\d+\/api\/ws) (\S+)\r?\n/.exec(line) ?? [];
      if (url && token) return { url, token };
      break;
    }
    throw new Error("The throwaway daemon failed to announce its loopback endpoint. No client connected.");
  } finally {
    reader.releaseLock();
  }
}

export async function launchChild({ dir, dataDir, workspaces }: TestDaemonPaths, registry = false) {
  const workspace = workspaces[0];
  if (!workspace) throw new Error("The throwaway daemon needs a test workspace.");
  const child = Bun.spawn(
    [
      process.execPath,
      new URL("../../src/main.ts", import.meta.url).pathname,
      "--data",
      dataDir,
      "--home",
      join(dir, "empty"),
      "--config",
      dir,
      "--workspace",
      workspace,
      "--listen",
      "127.0.0.1:0",
      "--model",
      "fake/fake",
      "--thread-host",
      new URL("../fixtures/fake-thread-host.ts", import.meta.url).pathname,
      "--workspace-host",
      new URL(registry ? "../../src/hosts/workspace.ts" : "../fixtures/fake-workspace-host.ts", import.meta.url)
        .pathname,
    ],
    { stdout: "pipe", stderr: "ignore", env: { HOME: dir, PI_OFFLINE: "1", PATH: process.env.PATH } },
  );
  const clients: ReturnType<typeof client>[] = [];
  async function crash() {
    if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
    for (const window of clients) window.close();
    await within("only the fixture daemon to exit", child.exited);
  }
  try {
    const endpoint = await within("the throwaway daemon address", announcement(child.stdout));
    const ui = client(endpoint);
    clients.push(ui);
    const other = client(endpoint);
    clients.push(other);
    const [project] = (await ui.call("workspaces.list", {})).workspaces;
    if (!project) throw new Error("The throwaway daemon did not load the test project.");
    await other.call("workspaces.list", {});
    return {
      ui,
      other,
      workspaceId: project.id,
      address: endpoint.url.replace("ws:", "http:").replace("/api/ws", ""),
      crash,
      [Symbol.asyncDispose]: crash,
    };
  } catch (error) {
    await crash();
    throw error;
  }
}
