/**
 * A connection to another server's daemon as one of its owner's windows (DMN-2011). It says the hello with the
 * key that server made for this omfp; every later frame goes to `received` untouched.
 */
import { decode, isObject } from "@omfp/core";
import { PROTOCOL_VERSION, type ServerState } from "@omfp/protocol";
import type { Entry } from "./book.ts";

/** How long a server may take from the first packet to its hello. */
export const DIAL_MS = 8_000;

/** Why another server did not take the connection, in words for its owner. */
export class Away extends Error {
  constructor(
    readonly state: Exclude<ServerState, "ready">,
    name: string,
  ) {
    super(
      {
        unreachable: `${name} does not answer`,
        refused: `${name} no longer accepts this omfp: remove it here and pair again`,
        incompatible: `${name} runs an omfp too old or too new for this one`,
      }[state],
    );
  }
}

export interface Hello {
  readonly client: string;
  readonly protocol: number;
  /** The other optional fields the window sent, passed on as they are. */
  readonly rest?: Readonly<Record<string, unknown>>;
}
export interface Line {
  readonly hello: Readonly<Record<string, unknown>>;
  readonly socket: WebSocket;
}

const Answer = decode.struct({ type: decode.oneOf(["response"]), id: decode.str, ok: decode.bool });
const HELLO_ID = "hello";

export function dial(
  entry: Entry,
  hello: Hello,
  on: { readonly received: (text: string) => void; readonly closed: (code: number, reason: string) => void },
  timeoutMs = DIAL_MS,
): { readonly ready: Promise<Line>; readonly close: () => void } {
  const { promise, resolve, reject } = Promise.withResolvers<Line>();
  const socket = new WebSocket(`${entry.origin.replace(/^http/, "ws")}/api/ws`);
  let ready = false;
  const fail = (state: Away["state"]) => {
    clearTimeout(timer);
    reject(new Away(state, entry.name));
    socket.close();
  };
  const timer = setTimeout(() => fail("unreachable"), timeoutMs);
  socket.onopen = () => {
    const params = { ...hello.rest, token: entry.token, protocol: hello.protocol, client: hello.client };
    socket.send(JSON.stringify({ type: "request", id: HELLO_ID, method: "system.hello", params }));
  };
  socket.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (typeof data !== "string") return;
    if (ready) {
      on.received(data);
      return;
    }
    const frame = parsed(data);
    const answer = decode.decodeOrUndefined(Answer, frame);
    if (!isObject(frame) || answer?.id !== HELLO_ID) return fail("incompatible");
    if (!answer.ok) {
      const code = isObject(frame.error) ? frame.error.code : undefined;
      return fail(code === "unauthorized" ? "refused" : "incompatible");
    }
    if (!isObject(frame.result)) return fail("incompatible");
    clearTimeout(timer);
    ready = true;
    resolve({ hello: frame.result, socket });
  };
  socket.onclose = ({ code, reason }) => {
    clearTimeout(timer);
    if (ready) on.closed(code, reason);
    else reject(new Away("unreachable", entry.name));
  };
  return { ready: promise, close: () => socket.close() };
}

export function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Asks one server a few things and hangs up. */
export async function visit<T>(
  entry: Entry,
  ask: (call: (method: string, params: unknown) => Promise<unknown>) => Promise<T>,
  timeoutMs = DIAL_MS,
): Promise<T> {
  const waiting = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  const gone = () => {
    for (const { reject } of waiting.values()) reject(new Away("unreachable", entry.name));
    waiting.clear();
  };
  const line = dial(
    entry,
    { client: "omfp/server", protocol: PROTOCOL_VERSION },
    {
      received: (text) => {
        const frame = parsed(text);
        const answer = decode.decodeOrUndefined(Answer, frame);
        const asked = answer && waiting.get(answer.id);
        if (!answer || !asked || !isObject(frame)) return;
        waiting.delete(answer.id);
        if (answer.ok) asked.resolve(frame.result);
        else asked.reject(new Away("incompatible", entry.name));
      },
      closed: gone,
    },
    timeoutMs,
  );
  const timer = setTimeout(() => {
    gone();
    line.close();
  }, timeoutMs);
  try {
    const { socket } = await line.ready;
    let next = 0;
    return await ask((method, params) => {
      const { promise, resolve, reject } = Promise.withResolvers<unknown>();
      const id = `q${++next}`;
      waiting.set(id, { resolve, reject });
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "request", id, method, params }));
      else gone();
      return promise;
    });
  } finally {
    clearTimeout(timer);
    line.close();
  }
}
