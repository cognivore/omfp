/**
 * The machines this window may be on (UI-1890..UI-1893): the list with the accounts signed in on each, adding one by
 * its sign-in link, and the way back. Moving loads the page again at the other machine's address, so nothing of one
 * machine's threads, files or drafts mixes with another's.
 */

import { decode } from "@omfp/core";
import { Badge, Button, Dialog, TextField } from "@omfp/kit";
import { MachineList } from "@omfp/protocol";
import { type FormEvent, type ReactNode, useState } from "react";
import {
  errorMessage,
  MACHINES,
  type OmfpHost,
  onMachine,
  reportError,
  useCall,
  useCommand,
  useConnection,
  useHost,
  useSupports,
  useWindowState,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";

const text = strings.shell.machines;

/** Where the window is and how it moves. */
export interface Place {
  /** The other machine the window is on; `undefined` on its own daemon's. */
  readonly machine: string | undefined;
  /** Loads the window on `machine`, keeping here what was typed and not sent. */
  readonly go: (host: OmfpHost, machine: string | undefined) => void;
}

/** The place of a browser's page. `keep` stores what was typed and throws when it does not fit. */
export function browserPlace(page: {
  readonly machine: string | undefined;
  readonly location: Pick<Location, "assign">;
  readonly keep: (host: OmfpHost) => void;
}): Place {
  return {
    machine: page.machine,
    go: (host, machine) => {
      page.keep(host);
      page.location.assign(onMachine("/", machine));
    },
  };
}

export function Machines({ place }: { readonly place: Place }): ReactNode {
  const host = useHost();
  const [open, setOpen] = useWindowState(MACHINES);
  const supported = useSupports("machines.list");
  useCommand({
    id: "machines.open",
    title: text.open,
    description: text.openDescription,
    aliases: ["machines"],
    enabled: () => supported,
    run: () => setOpen(true),
  });
  useCommand({
    id: "machines.home",
    title: text.back,
    aliases: ["machine-home"],
    enabled: () => place.machine !== undefined,
    run: () => move(host, place, undefined),
  });
  return open ? <MachinesDialog place={place} close={() => setOpen(false)} /> : null;
}

/** Leaves for `machine`, or stays and says so when what was typed cannot be kept. */
export function move(host: OmfpHost, place: Place, machine: string | undefined): void {
  try {
    place.go(host, machine);
  } catch {
    reportError(host, text.tooMuchDraft);
  }
}

function MachinesDialog({ place, close }: { readonly place: Place; readonly close: () => void }): ReactNode {
  const host = useHost();
  const online = useConnection().kind === "connected";
  const call = useCall();
  const request = useCall("machines.list", online ? {} : null);
  const list = decode.decodeOrUndefined(MachineList, request.data);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(undefined);
    try {
      await run();
      setAdding(false);
      setName("");
      setLink("");
      request.refresh();
    } catch (error) {
      setFailed(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    void act(() => call("machines.add", { name: name.trim(), link: link.trim() }));
  };
  const form = adding || list?.machines.length === 0;

  return (
    <Dialog
      isOpen
      title={text.title}
      onOpenChange={(state) => {
        if (!state) close();
      }}
      className="omfp-machines"
      data-testid="machines"
    >
      {place.machine !== undefined && (
        <div className="omfp-machines__row">
          <strong>{text.own}</strong>
          <Button size="sm" onPress={() => move(host, place, undefined)} data-testid="machine-home">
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
        list.machines.map((machine) => (
          <section
            key={machine.name}
            className="omfp-machines__machine"
            data-testid="machine"
            data-state={machine.state}
          >
            <div className="omfp-machines__row">
              <strong>{machine.name}</strong>
              {machine.name === place.machine ? (
                <Badge>{text.here}</Badge>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  isDisabled={machine.state !== "ready"}
                  onPress={() => move(host, place, machine.name)}
                  data-testid="machine-open"
                  aria-label={text.openMachine(machine.name)}
                >
                  {text.openButton}
                </Button>
              )}
              <Button
                size="sm"
                variant="quiet"
                isDisabled={busy}
                onPress={() => void act(() => call("machines.remove", { name: machine.name }))}
                data-testid="machine-remove"
                aria-label={text.removeMachine(machine.name)}
              >
                {text.remove}
              </Button>
            </div>
            {machine.state === "ready" ? (
              machine.accounts.length === 0 ? (
                <p>{text.noAccounts}</p>
              ) : (
                <ul className="omfp-machines__accounts" aria-label={text.accounts(machine.name)}>
                  {machine.accounts.map((account) => (
                    <li key={account.id} data-testid="machine-account">
                      {account.id} · {text.access[account.access]}
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <p data-testid="machine-problem">{text.state[machine.state]}</p>
            )}
          </section>
        ))
      )}
      {failed !== undefined && (
        <p role="alert" data-testid="machines-failed">
          {failed}
        </p>
      )}
      {form && online && (
        <form onSubmit={add} className="omfp-machines__add">
          <p>{text.how}</p>
          <TextField
            label={text.name}
            placeholder="dune"
            value={name}
            onChange={setName}
            inputProps={{ "data-testid": "machine-name", autoCapitalize: "off", autoComplete: "off" }}
          />
          <TextField
            label={text.link}
            description={text.linkHelp}
            type="password"
            value={link}
            onChange={setLink}
            inputProps={{ "data-testid": "machine-link", autoComplete: "off" }}
          />
          <Button
            type="submit"
            variant="primary"
            isPending={busy}
            isDisabled={name.trim() === "" || link.trim() === ""}
            data-testid="machine-add"
          >
            {text.add}
          </Button>
        </form>
      )}
      <div className="omfp-dialog__actions">
        {!form && list !== undefined && (
          <Button variant="quiet" onPress={() => setAdding(true)} data-testid="machine-add-open">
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
