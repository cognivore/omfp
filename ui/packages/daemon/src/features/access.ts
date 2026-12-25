/** PRT-700..PRT-702, DMN-2000..DMN-2003. Pairs apps with this daemon and takes their keys back. */
import { hostname } from "node:os";
import { decode } from "@omfp/core";
import { AppRef, PAIR_PATH, Paired, PairRequest } from "@omfp/protocol";
import type { AppKeys } from "../access/keys.ts";
import type { CallContext, Feature, KernelContext } from "../kernel/context.ts";
import { originAllowed } from "../kernel/http.ts";
import { RpcFailure } from "../rpc.ts";

const BODY_LIMIT = 2048;
const headers = { "cache-control": "no-store" };
const refused = (status: number, message: string) => Response.json({ message }, { status, headers });

/** `origin`: the public address its operator named; `removed`: closes the windows of an app. */
export function accessFeature(
  keys: AppKeys,
  { origin, removed }: { readonly origin: string | null; readonly removed: (id: string) => void },
): Feature {
  return {
    install(k: KernelContext) {
      const define = (name: string, run: (params: unknown) => unknown) =>
        k.methods.define(name, (params, { principal }: CallContext) => {
          if (principal.kind !== "window")
            throw new RpcFailure("unauthorized", "Only the owner's window says which apps may open this omfp.");
          return run(params);
        });
      define("access.invite", () => ({ ...keys.invite(), origin }));
      define("access.list", () => ({ apps: keys.list() }));
      define("access.remove", (raw) => {
        const app = decode.decodeOrUndefined(AppRef, raw);
        if (app === undefined)
          throw new RpcFailure(
            "bad_request",
            "Name the app to remove by its `id` from `access.list`. Nothing changed.",
          );
        keys.remove(app.id);
        removed(app.id);
        return {};
      });
      k.http.route(PAIR_PATH, (request, rest) => pair(keys, request, rest));
    },
  };
}

async function pair(keys: AppKeys, request: Request, rest: string): Promise<Response> {
  if (rest !== "") return refused(404, "not found");
  if (request.method !== "POST") return refused(405, "method not allowed");
  // Another site's page may not pair itself with a link the user opened here.
  if (!originAllowed(request.headers.get("origin"), request.headers.get("host"), []))
    return refused(403, "origin not allowed");
  const length = Number(request.headers.get("content-length") ?? Number.NaN);
  if (!Number.isInteger(length) || length < 1 || length > BODY_LIMIT) return refused(413, "the request is too large");
  let asked: PairRequest;
  try {
    asked = PairRequest(await request.json());
  } catch (error) {
    if (error instanceof decode.Invalid || error instanceof SyntaxError)
      return refused(400, "This is no pairing request. Open the whole link again.");
    throw error;
  }
  try {
    const paired = keys.redeem(asked.code, asked.name);
    return paired === undefined
      ? refused(410, "This link was already used or is older than ten minutes. Make a new one on the server.")
      : Response.json(Paired({ ...paired, host: hostname() }), { headers });
  } catch (error) {
    if (error instanceof RpcFailure) return refused(409, error.message);
    throw error;
  }
}
