/**
 * The journey of the iPhone app (UI-2030..UI-2032), started by `just test-app` in `ios/`, on a Mac with Xcode: two
 * servers that do not know each other, and `ios/Tests/Journey.swift` in the simulator named by its argument, which pairs
 * the app with both, starts one task on each with full access and continues a chat of the first on the second. What the
 * servers then hold is checked here.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PairedApps, pairLink, type ThreadList } from "@omfp/protocol";
import { startDaemon } from "../../daemon/src/index.ts";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { RawSocket, resultOf } from "../../daemon/test/kernel/support.ts";
import { FLAVOR_INIT, webBundle } from "./journey.ts";

const [simulator] = process.argv.slice(2);
if (simulator === undefined) throw new Error("Name the simulator to run in by its id.");

const webDir = await webBundle();
const dir = realpathSync(mkdtempSync(join(tmpdir(), "omfp-phone-")));
const shots = process.env.OMFP_SCREENSHOT_DIR ?? join(dir, "shots");
mkdirSync(shots, { recursive: true });

async function server(name: string, project: string) {
  const at = (part: string) => join(dir, name, part);
  const workspace = join(at("home"), project);
  mkdirSync(workspace, { recursive: true });
  mkdirSync(at("config"));
  const userInit = join(at("config"), "init.ts");
  writeFileSync(userInit, FLAVOR_INIT);
  const profiles = installProfiles(at("config"), workspace);
  profiles.write([profiles.claude], name);
  const daemon = await startDaemon({
    configDir: at("config"),
    dataDir: at("data"),
    home: at("home"),
    userInit,
    webDir,
    pi: false,
    log: (line) => console.error(`[${name}] ${line}`),
  });
  const ask = async <T>(method: string): Promise<T> => {
    const raw = await RawSocket.ready(daemon);
    try {
      return resultOf(await raw.request(method, {})) as T;
    } finally {
      raw.close();
    }
  };
  const { code } = await ask<{ code: string }>("access.invite");
  return { name, daemon, ask, link: pairLink(`http://localhost:${daemon.port}`, code) };
}

const servers = [await server("Atreides", "atlas"), await server("Fremen", "sietch")] as const;
const wrong: string[] = [];
try {
  // The Nix toolchain's own names must not reach Apple's tools.
  const { SDKROOT: _sdk, DEVELOPER_DIR: _developer, CC: _cc, LD: _ld, ...env } = process.env;
  const simctl = (...args: string[]) => ["/usr/bin/xcrun", "simctl", ...args];
  const run = Bun.spawn(simctl("launch", "--console", simulator, "tech.okashi.omfp.journey"), {
    env: { ...env, SIMCTL_CHILD_FIRST_LINK: servers[0].link, SIMCTL_CHILD_SECOND_LINK: servers[1].link },
    stdout: "pipe",
    stderr: "inherit",
  });
  const late = setTimeout(() => run.kill(), 240_000);
  let ended = "the app ended before its journey did";
  let rest = "";
  for await (const bytes of run.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + bytes).split(/\r?\n/);
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const [word, ...said] = line.split(" ");
      // The app holds still for a moment after it says so.
      if (word === "SHOT")
        await Bun.spawn(simctl("io", simulator, "screenshot", join(shots, `${said.join(" ")}.png`)), {
          env,
          stdout: "ignore",
          stderr: "ignore",
        }).exited;
      else if (word === "DONE") ended = "";
      else if (word === "FAILED") ended = said.join(" ");
      else console.log(line);
    }
    if (ended !== "the app ended before its journey did") break;
  }
  clearTimeout(late);
  run.kill();
  if (ended !== "") wrong.push(ended);
  for (const { name, ask } of servers) {
    const { threads } = await ask<ThreadList>("threads.list");
    // One task on each, then the first server's chat continued on the second.
    const expected = name === "Fremen" ? 2 : 1;
    if (threads.length !== expected || threads.some(({ harness }) => harness?.access !== "full"))
      wrong.push(
        `${name} holds ${JSON.stringify(threads.map(({ harness }) => harness))}, not ${expected} with full access`,
      );
  }
  // The test removed the second server from the app, which takes the key back there and nowhere else.
  const [kept, removed] = await Promise.all(servers.map(({ ask }) => ask<PairedApps>("access.list")));
  if (kept?.apps.length !== 1) wrong.push("the first server lost the app");
  if (removed?.apps.length !== 0) wrong.push("the removed server still has the app's key");
} finally {
  await Promise.all(servers.map(({ daemon }) => daemon.stop()));
  if (wrong.length === 0 && process.env.OMFP_SCREENSHOT_DIR !== undefined) rmSync(dir, { recursive: true });
}
console.log(wrong.length === 0 ? "The app drove both servers." : `${wrong.join("\n")}\nKept: ${dir}`);
process.exit(wrong.length === 0 ? 0 : 1);
