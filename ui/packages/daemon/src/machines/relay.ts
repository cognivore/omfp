/**
 * Opens another machine in this daemon's windows (D-43, DMN-1871..DMN-1874). A window connects to
 * `/api/machine/<name>` and says `system.hello` with this daemon's token, as on `/api/ws`. The daemon then says hello
 * to that machine with the token saved for it and passes every frame on, both ways. To that machine the window is one
 * of its owner's own: its projects, files, terminals, accounts and access levels, none of them copied here. Its token
 * never reaches the window.
 *
 * `machines.*` stays with this daemon, so such a window lists the same machines and finds its way back. Widgets, files
 * and images have secret paths of their own on each daemon: one unknown here is asked of the machines opened since the
 * start (DMN-1874).
 *
 * A machine that is away closes the window's socket with a reason and never with the codes of a refused token or
 * version (4401, 4426): those would make the window give up its own daemon's token.
 */
import { decode, isObject } from "@omfp/core";
import { MACHINE_SOCKET } from "@omfp/protocol";
import type { ServerWebSocket } from "bun";
import { CLOSE_TOO_SLOW, CLOSE_UNAUTHORIZED, HELLO_TIMEOUT_MS } from "../kernel/connection.ts";
import { toErrorBody } from "../kernel/errors.ts";
import type { MachineBook } from "./book.ts";
import { dial, type Hello, type Line, parsed } from "./line.ts";

/** Close code of a window whose machine is away, refuses the saved link or was removed; it tries again. */
export const CLOSE_MACHINE_AWAY = 4460;
const CLOSE_UNSUPPORTED = 1003;
/** The daemon's own limit for a window (PRT-630). */
const BUFFER_LIMIT_BYTES = 64 * 1024 * 1024;
const OWN = "machines.";
/** Secret paths remembered with the machine they belong to. */
const KNOWN_KEYS = 256;

export interface MachineSocketData {
  readonly name: string;
  pending: boolean;
  timer?: ReturnType<typeof setTimeout>;
  stage: "hello" | "dialling" | "open" | "closed";
  line?: { readonly close: () => void };
  far?: WebSocket;
}
type Socket = ServerWebSocket<{ machine?: MachineSocketData }>;

const Request = decode.struct({ id: decode.str, method: decode.str });
const HelloFields = decode.struct({ token: decode.str, client: decode.str, protocol: decode.int });

/** What the daemon answers itself on such a socket. */
export type OwnMethods = {
  readonly names: readonly string[];
  readonly call: (method: string, params: unknown) => Promise<unknown>;
};

export class MachineRelay {
  readonly #open = new Set<Socket>();
  /** The machines opened since the start: the only ones asked for a path unknown here. */
  readonly #visited = new Set<string>();
  readonly #owners = new Map<string, string>();
  #own: OwnMethods = { names: [], call: () => Promise.reject(new Error("no machine methods are installed")) };

  constructor(readonly book: MachineBook) {}

  /** The feature's methods, set once at its installation. */
  answers(own: OwnMethods): void {
    this.#own = own;
  }

  /** What an upgrade of `pathname` connects as; `undefined` when it names no machine. */
  accept(pathname: string): MachineSocketData | undefined {
    if (!pathname.startsWith(MACHINE_SOCKET)) return undefined;
    try {
      const name = decodeURIComponent(pathname.slice(MACHINE_SOCKET.length));
      return name === "" || name.includes("/") ? undefined : { name, pending: true, stage: "hello" };
    } catch {
      return undefined;
    }
  }

  open(socket: Socket): void {
    const data = socket.data.machine;
    if (data === undefined) return;
    this.#open.add(socket);
    data.timer = setTimeout(() => socket.close(CLOSE_UNAUTHORIZED, "system.hello timed out"), HELLO_TIMEOUT_MS);
  }

  /** One frame of the window. `tokenMatches` and `settled` are the daemon's: its token, its permit given back. */
  message(
    socket: Socket,
    message: string | Buffer,
    daemon: { readonly tokenMatches: (token: string) => boolean; readonly settled: () => void },
  ): void {
    const data = socket.data.machine;
    if (data === undefined || data.stage === "closed") return;
    if (data.stage === "open") {
      this.#pass(socket, data, message);
      return;
    }
    const frame = typeof message === "string" && data.stage === "hello" ? parsed(message) : undefined;
    const request = decode.decodeOrUndefined(Request, frame);
    const fields = isObject(frame) ? decode.decodeOrUndefined(HelloFields, frame.params) : undefined;
    if (request?.method !== "system.hello" || !fields || !daemon.tokenMatches(fields.token)) {
      this.#end(socket, CLOSE_UNAUTHORIZED, fields === undefined ? "system.hello required" : "invalid token");
      return;
    }
    this.settle(data, daemon.settled);
    data.stage = "dialling";
    const rest = isObject(frame) && isObject(frame.params) ? frame.params : {};
    const { client, protocol } = fields;
    void this.#connect(socket, data, request.id, { client, protocol, rest });
  }

  /** Gives back the permit of a socket not yet authenticated, once, and ends its deadline. */
  settle(data: MachineSocketData, settled: () => void): void {
    clearTimeout(data.timer);
    if (!data.pending) return;
    data.pending = false;
    settled();
  }

  closed(socket: Socket, settled: () => void): void {
    const data = socket.data.machine;
    if (data === undefined) return;
    this.#open.delete(socket);
    this.settle(data, settled);
    data.stage = "closed";
    data.line?.close();
  }

  /** Closes the windows open on machine `name`, or on any. */
  drop(name: string | undefined, code: number, reason: string): void {
    if (name === undefined) this.#visited.clear();
    else this.#visited.delete(name);
    for (const [key, owner] of this.#owners) if (name === undefined || owner === name) this.#owners.delete(key);
    for (const socket of [...this.#open])
      if (name === undefined || socket.data.machine?.name === name) this.#end(socket, code, reason);
  }

  async #connect(socket: Socket, data: MachineSocketData, id: string, hello: Hello): Promise<void> {
    let line: Line;
    try {
      const entry = this.book.get(data.name);
      if (entry === undefined) {
        this.#end(socket, CLOSE_MACHINE_AWAY, `there is no saved machine named ${data.name}`);
        return;
      }
      const dialled = dial(entry, hello, {
        received: (text) => this.#send(socket, text),
        closed: (code, reason) =>
          this.#end(socket, CLOSE_MACHINE_AWAY, `${data.name} closed the connection (${reason || code})`),
      });
      data.line = dialled;
      line = await dialled.ready;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // The book's failure and an unanswered call both explain themselves to the owner.
      this.#end(socket, CLOSE_MACHINE_AWAY, error.message);
      return;
    }
    if (socket.data.machine?.stage !== "dialling") {
      line.socket.close();
      return;
    }
    data.far = line.socket;
    data.stage = "open";
    this.#visited.add(data.name);
    const theirs = Array.isArray(line.hello.methods) ? line.hello.methods : [];
    const methods = [...theirs.filter((name) => typeof name === "string" && !name.startsWith(OWN)), ...this.#own.names];
    this.#send(socket, JSON.stringify({ type: "response", id, ok: true, result: { ...line.hello, methods } }));
  }

  #pass(socket: Socket, { far }: MachineSocketData, message: string | Buffer): void {
    if (far === undefined) return;
    if (typeof message !== "string") {
      this.#end(socket, CLOSE_UNSUPPORTED, "binary frames are not part of the protocol");
      return;
    }
    if (message.includes(OWN)) {
      const frame = parsed(message);
      const request = decode.decodeOrUndefined(Request, frame);
      if (request?.method.startsWith(OWN)) {
        void this.#answer(socket, request, isObject(frame) ? frame.params : undefined);
        return;
      }
    }
    if (far.bufferedAmount > BUFFER_LIMIT_BYTES) {
      this.#end(socket, CLOSE_TOO_SLOW, "the other machine reads too slowly");
      return;
    }
    far.send(message);
  }

  async #answer(socket: Socket, { id, method }: { id: string; method: string }, params: unknown): Promise<void> {
    try {
      const result = await this.#own.call(method, params);
      this.#send(socket, JSON.stringify({ type: "response", id, ok: true, result }));
    } catch (error) {
      this.#send(socket, JSON.stringify({ type: "response", id, ok: false, error: toErrorBody(error) }));
    }
  }

  #send(socket: Socket, text: string): void {
    if (socket.data.machine?.stage !== "open") return;
    if (socket.getBufferedAmount() > BUFFER_LIMIT_BYTES)
      this.#end(socket, CLOSE_TOO_SLOW, "the window reads too slowly");
    else socket.send(text);
  }

  #end(socket: Socket, code: number, reason: string): void {
    const data = socket.data.machine;
    if (data === undefined || data.stage === "closed") return;
    data.stage = "closed";
    data.line?.close();
    socket.close(code, clipped(reason));
  }

  /** Answers `/widgets/…`, `/files/…` and `/images/…` with a key that is not this daemon's. */
  async serve(request: Request, rest: string): Promise<Response> {
    const none = () => new Response("not found", { status: 404, headers: { "cache-control": "no-store" } });
    const [key = ""] = rest.split("/", 1);
    if (key === "" || (request.method !== "GET" && request.method !== "HEAD")) return none();
    const { pathname, search } = new URL(request.url);
    const owner = this.#owners.get(key);
    for (const name of owner === undefined ? this.#visited : [owner]) {
      const entry = this.book.get(name);
      if (entry === undefined) continue;
      const answer = await ask(entry.origin + pathname + search, request);
      if (answer === undefined || answer.status === 404) continue;
      if (this.#owners.size >= KNOWN_KEYS) this.#owners.clear();
      this.#owners.set(key, name);
      return answer;
    }
    return none();
  }
}

/** What of a request and an answer concerns the content; the rest concerns one connection or one login. */
const ASKED = ["range", "if-range", "if-none-match", "if-modified-since"];
const NOT_PASSED = ["connection", "keep-alive", "transfer-encoding", "content-encoding", "set-cookie"];

async function ask(url: string, request: Request): Promise<Response | undefined> {
  const headers = new Headers({ "accept-encoding": "identity" });
  for (const name of ASKED) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  let answer: Response;
  try {
    answer = await fetch(url, { method: request.method, headers, redirect: "error", signal: request.signal });
  } catch {
    // Away or gone: its window's own connection says so, and says why.
    return undefined;
  }
  const passed = new Headers(answer.headers);
  for (const name of NOT_PASSED) passed.delete(name);
  return new Response(answer.body, { status: answer.status, headers: passed });
}

/** A close reason holds 123 bytes. */
function clipped(reason: string): string {
  let text = reason;
  while (Buffer.byteLength(text) > 123) text = text.slice(0, -1);
  return text;
}
