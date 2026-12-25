/** UI-1890..UI-1893, DMN-1871. From a phone on one machine: add another, start a full-access agent there, come back. */
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ThreadList } from "@omfp/protocol";
import { startDaemon } from "../../daemon/src/index.ts";
import { installProfiles } from "../../daemon/test/kernel/profiles.ts";
import { RawSocket, resultOf } from "../../daemon/test/kernel/support.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-1890, UI-1891, UI-1892, UI-1893, DMN-1871
test(
  "a phone opens another computer through its own omfp and runs an agent there with full access",
  async () => {
    const j = await start("machines", { folders: ["atlas"], model: { native: "atlas" } });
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
    const screen = await phone(j, 390, { mobile: true });
    try {
      await screen.tap("[data-testid=area-button][data-area=threads]");
      await screen.tap("[data-testid=machines-open]");
      await j.type("[data-testid=machine-name]", "Dune");
      await j.type("[data-testid=machine-link]", `http://127.0.0.1:${far.port}/#token=${far.token}`);
      await screen.tap("[data-testid=machine-add]:not([disabled])");
      await j.element("[data-testid=machine-account]", "full access");
      await j.screenshot("list");
      await screen.tap("[data-testid=machine-open]");
      await j.until("the other machine's address", "location.search==='?machine=Dune'");
      await j.connected();
      expect(
        await j.session.execute("return document.documentElement.outerHTML.includes(arguments[0])", [far.token]),
      ).toBe(false);
      await screen.tap("[data-testid=area-button][data-area=threads]");
      await j.element("[data-testid=brand]", "@Dune");
      await j.element("[data-testid=sidebar]", "remote-work");
      await j.screenshot("there");
      await screen.tap("[data-testid=add-thread]");
      await screen.tap("[data-testid=harness-select] button:not([disabled])");
      await j.click("[role=option]", "Work · Claude Code");
      await j.element("[data-testid=draft-account]", "business · Dune · Full YOLO");
      await j.type("[data-testid=composer-input]", "Build it on the big machine.");
      await screen.tap("[data-testid=send]:not([disabled])");
      await j.element("[data-testid=message]", "started");
      await j.screenshot("agent");
      const [thread, ...others] = await farThreads();
      expect(others).toEqual([]);
      expect(thread?.harness).toMatchObject({ node: "Dune", access: "full" });
      expect((await j.call<ThreadList>("threads.list", {})).threads).toEqual([]);

      await far.stop();
      await j.element("[data-testid=connection-banner]", "Dune");
      await j.screenshot("away");
      await screen.tap("[data-testid=connection-home]");
      await j.until("this machine's address", "location.search===''");
      await j.connected();
    } finally {
      screen.close();
      await far.stop();
    }
  },
  JOURNEY_MS,
);
