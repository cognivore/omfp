/**
 * The servers this window may be on (UI-2010..UI-2013): the list with the accounts signed in on each, adding one by
 * its pairing link, and the way back. Moving loads the page again at the other server's address, so nothing of one
 * server's threads, files or drafts mixes with another's.
 */

import { decode } from "@omfp/core";
import { Badge, Button, Dialog, TextField } from "@omfp/kit";
import { ServerList } from "@omfp/protocol";
import { type FormEvent, type ReactNode, useState } from "react";
import {
  errorMessage,
  type OmfpHost,
  onServer,
  type Reached,
  reportError,
  SERVERS,
  SPREAD,
  useCall,
  useCommand,
  useConnection,
  useHost,
  useSupports,
  useWindowState,
} from "../sdk/index.ts";
import type { AskApp } from "../sdk/phone-app.ts";
import { strings } from "../strings/index.ts";

const text = strings.shell.servers;

/** Where the window is and how it moves. */
export interface Place {
  /** The other server the window is on; `undefined` on its own daemon's. */
  readonly server: string | undefined;
  /** Loads the window on `server`, at one of its threads if named, keeping here what was typed and not sent. */
  readonly go: (host: OmfpHost, server: string | undefined, threadId?: string) => void;
  /** A connection of its own to `server`, beside the window's. */
  readonly reach: (server: string | undefined) => Reached;
  /** The id of this app's own key on the daemon that served the page, if it was paired. */
  readonly pairedAs?: () => string | undefined;
  /** The phone app around the page (UI-2030). */
  readonly app?: AskApp | undefined;
}

/** The place of a browser's page. `keep` stores what was typed and throws when it does not fit. */
export function browserPlace(page: {
  readonly server: string | undefined;
  readonly location: Pick<Location, "assign">;
  readonly keep: (host: OmfpHost) => void;
  readonly reach: Place["reach"];
  readonly pairedAs?: Place["pairedAs"];
  readonly app?: Place["app"];
}): Place {
  return {
    server: page.server,
    reach: page.reach,
    ...(page.pairedAs === undefined ? {} : { pairedAs: page.pairedAs }),
    app: page.app,
    go: (host, server, threadId) => {
      page.keep(host);
      const at = threadId === undefined ? "/" : `/#thread=${encodeURIComponent(threadId)}`;
      page.location.assign(onServer(at, server));
    },
  };
}

export function Servers({ place }: { readonly place: Place }): ReactNode {
  const host = useHost();
  const [open, setOpen] = useWindowState(SERVERS);
  const supported = useSupports("servers.list");
  useCommand({
    id: "servers.open",
    title: text.open,
    description: text.openDescription,
    aliases: ["servers"],
    enabled: () => supported,
    run: () => setOpen(true),
  });
  useCommand({
    id: "servers.home",
    title: text.back,
    aliases: ["server-home"],
    enabled: () => place.server !== undefined,
    run: () => move(host, place, undefined),
  });
  return open ? <ServersDialog place={place} close={() => setOpen(false)} /> : null;
}

/** Leaves for `server`, or stays and says so when what was typed cannot be kept. */
export function move(host: OmfpHost, place: Place, server: string | undefined, threadId?: string): void {
  try {
    place.go(host, server, threadId);
  } catch {
    reportError(host, text.tooMuchDraft);
  }
}

function ServersDialog({ place, close }: { readonly place: Place; readonly close: () => void }): ReactNode {
  const host = useHost();
  const online = useConnection().kind === "connected";
  const call = useCall();
  const request = useCall("servers.list", online ? {} : null);
  const list = decode.decodeOrUndefined(ServerList, request.data);
  const [adding, setAdding] = useState(false);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(undefined);
    try {
      await run();
      setAdding(false);
      setLink("");
      request.refresh();
    } catch (error) {
      setFailed(errorMessage(error));
      // A removal that could not reach the server still changed the list.
      request.refresh();
    } finally {
      setBusy(false);
    }
  };
  const remove = async (name: string) => {
    const { keyRemoved } = await call("servers.remove", { name });
    if (!keyRemoved) throw new Error(text.keyStays(name));
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    void act(() => call("servers.add", { link: link.trim() }));
  };
  const form = adding || list?.servers.length === 0;

  return (
    <Dialog
      isOpen
      title={text.title}
      onOpenChange={(state) => {
        if (!state) close();
      }}
      className="omfp-servers"
      data-testid="servers"
    >
      {place.server !== undefined && (
        <div className="omfp-servers__row">
          <strong>{text.own}</strong>
          <Button size="sm" onPress={() => move(host, place, undefined)} data-testid="server-home">
            {text.goBack}
          </Button>
        </div>
      )}
      {!online ? (
        <p>{text.waiting}</p>
      ) : request.error !== undefined ? (
        <p role="alert">{errorMessage(request.error)}</p>
      ) : list === undefined ? (
        <p>{text.looking}</p>
      ) : (
        list.servers.map((server) => (
          <section key={server.name} className="omfp-servers__server" data-testid="server" data-state={server.state}>
            <div className="omfp-servers__row">
              <strong>{server.name}</strong>
              {server.name === place.server ? (
                <Badge>{text.here}</Badge>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  isDisabled={server.state !== "ready"}
                  onPress={() => move(host, place, server.name)}
                  data-testid="server-open"
                  aria-label={text.openServer(server.name)}
                >
                  {text.openButton}
                </Button>
              )}
              <Button
                size="sm"
                variant="quiet"
                isDisabled={busy}
                onPress={() => void act(() => remove(server.name))}
                data-testid="server-remove"
                aria-label={text.removeServer(server.name)}
              >
                {text.remove}
              </Button>
            </div>
            {server.state === "ready" ? (
              server.accounts.length === 0 ? (
                <p>{text.noAccounts}</p>
              ) : (
                <ul className="omfp-servers__accounts" aria-label={text.accounts(server.name)}>
                  {server.accounts.map((account) => (
                    <li key={account.id} data-testid="server-account">
                      {account.id} · {text.access[account.access]}
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <p data-testid="server-problem">{text.state[server.state]}</p>
            )}
          </section>
        ))
      )}
      {failed !== undefined && (
        <p role="alert" data-testid="servers-failed">
          {failed}
        </p>
      )}
      {form && online && (
        <form onSubmit={add} className="omfp-servers__add">
          <p>{text.how}</p>
          <TextField
            label={text.link}
            description={text.linkHelp}
            type="password"
            value={link}
            onChange={setLink}
            inputProps={{ "data-testid": "server-link", autoComplete: "off" }}
          />
          <Button
            type="submit"
            variant="primary"
            isPending={busy}
            isDisabled={link.trim() === ""}
            data-testid="server-add"
          >
            {text.add}
          </Button>
        </form>
      )}
      <div className="omfp-dialog__actions">
        {list !== undefined && (list.servers.length > 0 || place.app !== undefined) && (
          <Button
            variant="secondary"
            onPress={() => {
              close();
              host.window.set(SPREAD, {});
            }}
            data-testid="servers-start"
          >
            {strings.shell.spread.button}
          </Button>
        )}
        {place.app !== undefined && (
          <Button
            variant="secondary"
            onPress={() => {
              close();
              place.app?.({ kind: "servers" });
            }}
            data-testid="servers-app"
          >
            {text.inApp}
          </Button>
        )}
        {!form && list !== undefined && (
          <Button variant="quiet" onPress={() => setAdding(true)} data-testid="server-add-open">
            {text.addAnother}
          </Button>
        )}
        <Button variant="quiet" onPress={close}>
          {text.close}
        </Button>
      </div>
    </Dialog>
  );
}
