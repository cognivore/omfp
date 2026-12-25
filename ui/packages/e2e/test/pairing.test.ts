/** Opens a pairing link in a browser that never saw the daemon's token. */
import { afterEach, expect, test } from "bun:test";
import { Invitation, PairedApps, pairLink } from "@omfp/protocol";
import { Connection } from "../../desktop/src/remote.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2000
test(
  "a link pairs the browser, a second use says why not, and removing the app ends its window",
  async () => {
    const journey = await start("pairing", { size: { width: 390, height: 780 } });
    const { session, origin, daemon } = journey;
    const owner = await Connection.open(daemon);
    try {
      const { code } = Invitation(await owner.call("access.invite", {}));
      const fresh = async () => {
        await session.execute("localStorage.clear();");
        await session.navigate("about:blank");
        await session.navigate(pairLink(origin, code));
      };
      await fresh();
      await journey.connected();
      expect(await session.execute("return location.href;")).not.toContain(code);
      expect(await session.execute("return localStorage.getItem('omfp.token');")).not.toBe(daemon.token);

      const { apps } = PairedApps(await owner.call("access.list", {}));
      expect(apps).toHaveLength(1);
      await owner.call("access.remove", { id: apps[0]?.id });
      await journey.element("[data-testid=token-rejected]");

      await fresh();
      await journey.element("[data-testid=pairing-failed]", "already used");
      await journey.screenshot("used-link");
    } finally {
      owner.close();
    }
  },
  JOURNEY_MS,
);
