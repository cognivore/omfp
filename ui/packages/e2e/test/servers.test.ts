/** UI-2010..UI-2013, DMN-2011. From a phone on one server: add another, start a full-access agent there, come back. */
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { pairLink, type ThreadList } from "@omfp/protocol";
import { startDaemon } from "../../daemon/src/index.ts";
import { nameFor } from "../../daemon/src/servers/book.ts";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { RawSocket, resultOf } from "../../daemon/test/kernel/support.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2010, UI-2011, UI-2012, UI-2013, DMN-2011
test(
  "a phone opens another computer through its own omfp and runs an agent there with full access",
  async () => {
    const j = await start("servers", { folders: ["atlas"], model: { native: "atlas" } });
    const config = join(j.dir, "far-config");
    const home = join(j.dir, "far-home");
    const workspace = join(home, "remote-work");
    mkdirSync(config);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "only-there.txt"), "far away");
    const userInit = join(config, "init.ts");
    copyFileSync(join(j.dir, "config", "init.ts"), userInit);
    const profiles = installProfiles(config, workspace);
    profiles.write([profiles.claude], "Dune");
    const far = await startDaemon({ configDir: config, dataDir: join(j.dir, "far-data"), userInit, home, pi: false });
    const farThreads = async () => {
      const raw = await RawSocket.ready(far);
      try {
        return (resultOf(await raw.request("threads.list", {})) as ThreadList).threads;
      } finally {
        raw.close();
      }
    };
    const owner = await RawSocket.ready(far);
    const { code } = resultOf(await owner.request("access.invite", {})) as { code: string };
    owner.close();
    const name = nameFor(hostname(), []);
    const screen = await phone(j, 390, { mobile: true });
    try {
      await screen.tap("[data-testid=area-button][data-area=threads]");
      await screen.tap("[data-testid=servers-open]");
      await j.type("[data-testid=server-link]", pairLink(`http://127.0.0.1:${far.port}`, code));
      await screen.tap("[data-testid=server-add]:not([disabled])");
      await j.element("[data-testid=server-account]", "full access");
      await j.screenshot("list");
      await screen.tap("[data-testid=server-open]");
      await j.until(
        "the other server's address",
        `new URLSearchParams(location.search).get('server')===${JSON.stringify(name)}`,
      );
      await j.connected();
      expect(
        await j.session.execute("return document.documentElement.outerHTML.includes(arguments[0])", [far.token]),
      ).toBe(false);
      await screen.tap("[data-testid=area-button][data-area=threads]");
      await j.element("[data-testid=brand]", `@${name}`);
      await j.element("[data-testid=sidebar]", "remote-work");
      await j.screenshot("there");
      await screen.tap("[data-testid=add-thread]");
      await screen.tap("[data-testid=harness-select] button:not([disabled])");
      await j.click("[role=option]", "Work · Claude Code");
      await j.element("[data-testid=draft-account]", "business · Dune · Full YOLO");
      await j.type("[data-testid=composer-input]", "Build it on the big server.");
      await screen.tap("[data-testid=send]:not([disabled])");
      await j.element("[data-testid=message]", "started");
      await j.screenshot("agent");
      const [thread, ...others] = await farThreads();
      expect(others).toEqual([]);
      expect(thread?.harness).toMatchObject({ node: "Dune", access: "full" });
      expect((await j.call<ThreadList>("threads.list", {})).threads).toEqual([]);

      await far.stop();
      await j.element("[data-testid=connection-banner]", name);
      await j.screenshot("away");
      await screen.tap("[data-testid=connection-home]");
      await j.until("this server's address", "location.search===''");
      await j.connected();
    } finally {
      screen.close();
      await far.stop();
    }
  },
  JOURNEY_MS,
);
