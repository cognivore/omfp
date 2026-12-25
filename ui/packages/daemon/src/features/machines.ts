/** PRT-690, DMN-1870..DMN-1874. Only a window says which other machines its owner controls, or sees them. */
import { decode } from "@omfp/core";
import {
  AddMachine,
  HarnessCatalog,
  INDEX_TOPIC,
  type Machine,
  type MachineAccount,
  MachineList,
  MachineRef,
} from "@omfp/protocol";
import type { CallContext, Feature, KernelContext } from "../kernel/context.ts";
import { type Entry, parseLink } from "../machines/book.ts";
import { Away, visit } from "../machines/line.ts";
import { CLOSE_MACHINE_AWAY, type MachineRelay } from "../machines/relay.ts";
import { RpcFailure } from "../rpc.ts";

const Projects = decode.struct({
  state: decode.struct({ workspaces: decode.arrayOf(decode.struct({ id: decode.str })) }),
});

/** The accounts signed in on a machine, those with full access first. */
export async function survey(entry: Entry): Promise<Machine> {
  const { name, origin } = entry;
  try {
    const accounts = await visit(entry, async (call) => {
      const index = decode.decodeOrUndefined(Projects, await call("subscribe", { topic: INDEX_TOPIC }));
      if (index === undefined) throw new Away("incompatible", name);
      const found = new Map<string, MachineAccount>();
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

export function machinesFeature(relay: MachineRelay): Feature {
  const { book } = relay;
  function input<T>(decoder: decode.Decoder<T>, raw: unknown): T {
    const value = decode.decodeOrUndefined(decoder, raw);
    if (value === undefined)
      throw new RpcFailure(
        "bad_request",
        "Nothing changed. A machine needs a name of up to 63 letters, digits, dots, dashes or underscores, and its sign-in link.",
      );
    return value;
  }
  const methods: Readonly<Record<string, (params: unknown) => Promise<unknown>>> = {
    "machines.list": async () => MachineList({ machines: await Promise.all(book.all().map(survey)) }),
    "machines.add": async (raw) => {
      const { name, link } = input(AddMachine, raw);
      const entry = parseLink(name, link);
      if (entry === undefined)
        throw new RpcFailure(
          "bad_request",
          "This is no sign-in link omfp can use. Nothing was added. It starts with https://, or with http://127.0.0.1 for a tunnel, and carries #token= at its end.",
        );
      try {
        // The other machine takes the token or it does not: that is the proof, so nothing is saved before it.
        await visit(entry, () => Promise.resolve());
      } catch (error) {
        if (!(error instanceof Away)) throw error;
        const why =
          error.state === "refused"
            ? `${name} did not accept the token of this link. Copy a fresh link there.`
            : error.state === "unreachable"
              ? `No omfp answered at ${entry.origin} from this machine. Check that it runs and that the address or tunnel is right.`
              : error.message;
        throw new RpcFailure("conflict", `${why} Nothing was added.`, { reason: error.state });
      }
      book.put(entry);
      relay.drop(name, CLOSE_MACHINE_AWAY, `the link to ${name} was replaced`);
      return {};
    },
    "machines.remove": async (raw) => {
      const { name } = input(MachineRef, raw);
      book.remove(name);
      relay.drop(name, CLOSE_MACHINE_AWAY, `${name} was removed`);
      return {};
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
            throw new RpcFailure("unauthorized", "Only a window can manage other machines. Ask the owner to do it.");
          return call(name, params);
        });
      for (const prefix of ["/widgets", "/files", "/images"])
        k.http.route(prefix, (request, rest) => relay.serve(request, rest));
    },
  };
}
