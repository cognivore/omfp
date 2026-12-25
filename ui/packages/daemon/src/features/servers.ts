/** PRT-710, DMN-2010..DMN-2014. Only a window says which other servers its owner controls, or sees them. */
import { hostname } from "node:os";
import { decode } from "@omfp/core";
import {
  AddServer,
  HarnessCatalog,
  INDEX_TOPIC,
  PAIR_PATH,
  Paired,
  parsePairLink,
  type Server,
  type ServerAccount,
  ServerList,
  ServerRef,
} from "@omfp/protocol";
import type { CallContext, Feature, KernelContext } from "../kernel/context.ts";
import { RpcFailure } from "../rpc.ts";
import { type Entry, nameFor } from "../servers/book.ts";
import { Away, DIAL_MS, visit } from "../servers/line.ts";
import type { ServerRelay } from "../servers/relay.ts";

const Projects = decode.struct({
  state: decode.struct({ workspaces: decode.arrayOf(decode.struct({ id: decode.str })) }),
});

/** The accounts signed in on a server, those with full access first. */
export async function survey(entry: Entry): Promise<Server> {
  const { name, origin } = entry;
  try {
    const accounts = await visit(entry, async (call) => {
      const index = decode.decodeOrUndefined(Projects, await call("subscribe", { topic: INDEX_TOPIC }));
      if (index === undefined) throw new Away("incompatible", name);
      const found = new Map<string, ServerAccount>();
      const catalogs = index.state.workspaces.map(async ({ id }) => {
        try {
          return decode.decodeOrUndefined(HarnessCatalog, await call("harnesses.list", { workspaceId: id }));
        } catch (error) {
          // A project removed meanwhile, or an omfp without native accounts, leaves the others.
          if (error instanceof Away && error.state === "incompatible") return undefined;
          throw error;
        }
      });
      for (const catalog of await Promise.all(catalogs))
        for (const { identity } of catalog?.profiles ?? []) {
          const { id, kind, account, access } = identity;
          if (found.size < 64) found.set(id, { id, kind, account, access });
        }
      return [...found.values()].sort((a, b) => Number(b.access === "full") - Number(a.access === "full"));
    });
    return { name, origin, state: "ready", accounts };
  } catch (error) {
    if (!(error instanceof Away)) throw error;
    return { name, origin, state: error.state, accounts: [] };
  }
}

const Refusal = decode.struct({ message: decode.str });

/** Exchanges the link's code at the other server. A redirect is a sign-in page in front of it, which no omfp can pass. */
async function redeem({ origin, code }: { readonly origin: string; readonly code: string }): Promise<Paired> {
  let status: number | undefined;
  let body: unknown;
  try {
    const response = await fetch(origin + PAIR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: `omfp on ${hostname()}`.slice(0, 80) }),
      redirect: "manual",
      signal: AbortSignal.timeout(DIAL_MS),
    });
    ({ status } = response);
    body = await response.json();
  } catch {
    // The status says how far it came; the words below say what to do.
  }
  const paired = status === 200 ? decode.decodeOrUndefined(Paired, body) : undefined;
  if (paired !== undefined) return paired;
  const said = decode.decodeOrUndefined(Refusal, body)?.message;
  const why =
    said ??
    (status === undefined
      ? `No omfp answered at ${origin} from this computer. Check that it runs and that the address is right.`
      : status === 401 || (status >= 300 && status < 400)
        ? `${origin} asks for a sign-in before omfp. Its operator has to let ${PAIR_PATH} and /api/ws through: omfp checks the key itself.`
        : `What answers at ${origin} is no omfp that can be paired (status ${status}). Update omfp there.`);
  throw new RpcFailure("conflict", `${why} Nothing was added.`, { status: status ?? null });
}

/** Whether the other server confirmed that `entry`'s key opens it no more. */
async function takeBack(entry: Entry): Promise<boolean> {
  const refused = (error: unknown) => {
    if (!(error instanceof Away)) throw error;
    return error.state === "refused";
  };
  try {
    await visit(entry, (call) => call("access.remove", { id: entry.app }));
    return true;
  } catch (error) {
    if (refused(error)) return true;
  }
  // Taking the key back ends that very connection, perhaps before its answer: the key itself tells.
  try {
    await visit(entry, () => Promise.resolve());
    return false;
  } catch (error) {
    return refused(error);
  }
}

export function serversFeature(relay: ServerRelay): Feature {
  const { book } = relay;
  function input<T>(decoder: decode.Decoder<T>, raw: unknown): T {
    const value = decode.decodeOrUndefined(decoder, raw);
    if (value === undefined)
      throw new RpcFailure(
        "bad_request",
        "Nothing changed. Adding a server needs its pairing `link`; removing one needs its `name` from `servers.list`.",
      );
    return value;
  }
  const methods: Readonly<Record<string, (params: unknown) => Promise<unknown>>> = {
    "servers.list": async () => ServerList({ servers: await Promise.all(book.all().map(survey)) }),
    "servers.add": async (raw) => {
      const link = parsePairLink(input(AddServer, raw).link);
      if (link === undefined)
        throw new RpcFailure(
          "bad_request",
          "This is no pairing link. Nothing was added. Run `omfp pair` on the other server and paste the whole line: https://…/#pair=….",
        );
      book.room();
      const { id, key, host } = await redeem(link);
      const name = nameFor(
        host,
        book.all().map((entry) => entry.name),
      );
      book.add({ name, origin: link.origin, app: id, token: key });
      return { name };
    },
    "servers.remove": async (raw) => {
      const entry = book.remove(input(ServerRef, raw).name);
      relay.forget(entry.name);
      return { keyRemoved: await takeBack(entry) };
    },
  };
  return {
    install(k: KernelContext) {
      const names = Object.keys(methods);
      const call = (method: string, params: unknown): Promise<unknown> => {
        const run = methods[method];
        return run === undefined
          ? Promise.reject(new RpcFailure("bad_request", `unknown method \`${method}\``))
          : run(params);
      };
      relay.answers({ names, call });
      for (const name of names)
        k.methods.define(name, (params, { principal }: CallContext) => {
          if (principal.kind !== "window")
            throw new RpcFailure("unauthorized", "Only a window can manage other servers. Ask the owner to do it.");
          return call(name, params);
        });
      for (const prefix of ["/widgets", "/files", "/images"])
        k.http.route(prefix, (request, rest) => relay.serve(request, rest));
    },
  };
}
