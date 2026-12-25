import { expect, test } from "bun:test";
import { appName, redeem, takePairing } from "../../src/vm/pairing.ts";

// spec: UI-2000
test("the code leaves the address bar at once and the rest stays", () => {
  const shown: string[] = [];
  const history = {
    replaceState: (_s: unknown, _t: string, url?: string | URL | null) => void shown.push(String(url)),
  };
  const at = (hash: string) => takePairing({ location: { hash, pathname: "/", search: "" }, history });
  expect(at("#pair=abc&thread=t1")).toBe("abc");
  expect(at("#pair=")).toBeUndefined();
  expect(at("#thread=t1")).toBeUndefined();
  expect(shown).toEqual(["/#thread=t1", "/"]);
});

// spec: UI-2000
test("a refused link says why in the server's words, and a page that is no omfp is a failure", async () => {
  const answering = (response: Response) => () => Promise.resolve(response);
  const key = "k".repeat(43);
  expect(await redeem("c", "Phone", answering(Response.json({ id: "abcdefgh", key, host: "dune" })))).toEqual({
    kind: "paired",
    id: "abcdefgh",
    key,
  });
  expect(await redeem("c", "Phone", answering(Response.json({ message: "used" }, { status: 410 })))).toEqual({
    kind: "failed",
    message: "used",
  });
  expect(await redeem("c", "Phone", answering(new Response("<html>")))).toEqual({ kind: "failed", message: undefined });
  expect(await redeem("c", "Phone", () => Promise.reject(new TypeError("offline")))).toMatchObject({ kind: "failed" });
});

test("an app is named after its device", () => {
  expect(appName("Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) Safari/604.1")).toBe("iPhone (Safari)");
  expect(appName("Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/140 Electron/45 Safari/537")).toBe("Mac (Chrome)");
  expect(appName("")).toBe("Device (omfp)");
});
