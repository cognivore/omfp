/** UI-2010..UI-2013, DMN-2011. From a phone on one server: add another, start a full-access agent there, come back. */
import { afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdirSync } from "node:fs";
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

/** One more server with a project `remote-work` and a Claude account with full access. */
async function another(j: Awaited<ReturnType<typeof start>>, label: string) {
  const config = join(j.dir, `${label}-config`);
  const home = join(j.dir, `${label}-home`);
  const workspace = join(home, "remote-work");
  mkdirSync(config);
  mkdirSync(workspace, { recursive: true });
  const userInit = join(config, "init.ts");
  copyFileSync(join(j.dir, "config", "init.ts"), userInit);
  const profiles = installProfiles(config, workspace);
  profiles.write([profiles.claude], "Dune");
  const daemon = await startDaemon({
    configDir: config,
    dataDir: join(j.dir, `${label}-data`),
    userInit,
    home,
    pi: false,
  });
  const ask = async <T>(method: string, params: unknown = {}): Promise<T> => {
    const raw = await RawSocket.ready(daemon);
    try {
      return resultOf(await raw.request(method, params)) as T;
    } finally {
      raw.close();
    }
  };
  const { code } = await ask<{ code: string }>("access.invite");
  return {
    daemon,
    ask,
    link: pairLink(`http://127.0.0.1:${daemon.port}`, code),
    threads: async () => (await ask<ThreadList>("threads.list")).threads,
  };
}

// spec: UI-2010, UI-2011, UI-2012, UI-2013, DMN-2011
test(
  "a phone opens another computer through its own omfp and runs an agent there with full access",
  async () => {
    const j = await start("servers", { folders: ["atlas"], model: { native: "atlas" } });
    const name = nameFor(hostname(), []);
    const { daemon: far, link, threads: farThreads } = await another(j, "far");
    const screen = await phone(j, 390, { mobile: true });
    try {
      await screen.tap("[data-testid=area-button][data-area=threads]");
      await screen.tap("[data-testid=servers-open]");
      await j.type("[data-testid=server-link]", link);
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

// spec: UI-2020, UI-2021, UI-2022, PRT-720
test(
  "a phone continues one chat on two servers at once, with full access, and opens it there",
  async () => {
    const j = await start("spread", { folders: ["atlas"], model: { native: "atlas" } });
    const first = await another(j, "first");
    const second = await another(j, "second");
    const name = nameFor(hostname(), []);
    for (const { link } of [first, second]) await j.call("servers.add", { link });
    const screen = await phone(j, 390, { mobile: true });
    try {
      await screen.tap("[data-testid=area-button][data-area=threads]");
      await screen.tap("[data-testid=add-thread]");
      await screen.tap("[data-testid=harness-select] button:not([disabled])");
      await j.click("[role=option]", "Claude Code");
      await j.type("[data-testid=composer-input]", "The plan is to split the tests.");
      await screen.tap("[data-testid=send]:not([disabled])");
      await j.element("[data-testid=message]", "started");
      await screen.tap("[data-testid=phone-continue]");
      await screen.tap("[data-testid=handoff-servers]");
      const box = (server: string) => `[data-testid=spread-server][data-server="${server}"]`;
      for (const server of [name, `${name}-2`]) {
        await screen.tap(`${box(server)} [data-testid=spread-tick]`);
        await j.element(`${box(server)} [data-testid=spread-account]`, "Full YOLO");
      }
      await j.type("[data-testid=spread-prompt]", "Do your half.");
      await j.screenshot("ready");
      const fits = `return [...document.querySelectorAll('[data-testid=spread] *')]
        .every((el) => el.getBoundingClientRect().right <= innerWidth);`;
      expect(await j.session.execute(fits)).toBe(true);
      await screen.tap("[data-testid=spread-start]:not([disabled])", "Start on 2 servers");
      for (const server of [name, `${name}-2`]) await j.element(`${box(server)} [data-testid=spread-started]`);
      await j.screenshot("started");
      for (const { threads, daemon } of [first, second]) {
        const [thread, ...others] = await threads();
        expect(others).toEqual([]);
        expect(thread).toMatchObject({ title: "Do your half.", harness: { access: "full" } });
        // Neither server was told of any other.
        expect(JSON.stringify(thread)).not.toContain(String(j.daemon.port));
        expect(daemon.port).not.toBe(j.daemon.port);
      }
      await screen.tap(`${box(`${name}-2`)} [data-testid=spread-open]`);
      await j.element("[data-testid=message]", "The plan is to split the tests.");
      expect(await j.session.execute("return new URLSearchParams(location.search).get('server');")).toBe(`${name}-2`);
    } finally {
      screen.close();
      await first.daemon.stop();
      await second.daemon.stop();
    }
  },
  JOURNEY_MS,
);
