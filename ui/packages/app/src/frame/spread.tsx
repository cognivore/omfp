/** Starts one piece of work on the servers ticked (UI-2020..UI-2022), each in a project and with an account of its own. */

import { decode } from "@omfp/core";
import { Button, Checkbox, Dialog, Select, TextArea } from "@omfp/kit";
import { type CarriedChat, type HarnessOption, ServerList, type Workspace } from "@omfp/protocol";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  daemonMessage,
  errorMessage,
  mayHaveRun,
  type Reached,
  SPREAD,
  useCall,
  useCommand,
  useConnection,
  useHost,
  useSupports,
  useThreadActions,
  useThreads,
  useWindowState,
  useWorkspaces,
} from "../sdk/index.ts";
import { accountsOf, likelyProject, startThere, type Work, within } from "../sdk/spread.ts";
import { strings } from "../strings/index.ts";
import { move, type Place } from "./servers.tsx";

const text = strings.shell.spread;
const { profileName } = strings.shell.header;
const ANSWER_MS = 10_000;
const MAX_PROMPT = 65_536;

export function Spread({ place }: { readonly place: Place }): ReactNode {
  const [open, setOpen] = useWindowState(SPREAD);
  const supported = useSupports("servers.list");
  useCommand({
    id: "servers.start",
    title: text.open,
    description: text.openDescription,
    aliases: ["spread"],
    enabled: () => supported,
    run: () => setOpen({}),
  });
  return open === undefined ? null : (
    <SpreadDialog place={place} threadId={open.threadId} close={() => setOpen(undefined)} />
  );
}

type Outcome =
  | { readonly kind: "starting" }
  | { readonly kind: "started"; readonly threadId: string }
  | { readonly kind: "unknown" }
  | { readonly kind: "failed"; readonly why: string };

/** What a ticked server is ready to start with. */
type Ready = (work: Work) => Promise<string>;

function SpreadDialog({
  place,
  threadId,
  close,
}: {
  readonly place: Place;
  readonly threadId: string | undefined;
  readonly close: () => void;
}): ReactNode {
  const online = useConnection().kind === "connected";
  const call = useCall();
  const source = useThreads().get(threadId ?? "");
  const project = useWorkspaces().get(source?.workspaceId ?? "")?.name;
  const request = useCall("servers.list", online ? {} : null);
  const list = decode.decodeOrUndefined(ServerList, request.data);
  const [prompt, setPrompt] = useState("");
  const [whole, setWhole] = useState(true);
  const [ready, setReady] = useState<ReadonlyMap<string, Ready>>(new Map());
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map());
  const [failed, setFailed] = useState<string>();
  const [busy, setBusy] = useState(false);

  const carries = source !== undefined && whole;
  const said = prompt.trim() === "" && carries ? strings.shell.handoff.resume : prompt;
  // A server where it started, or may have, is not asked again by the same press.
  const due = [...ready].filter(([key]) => {
    const kind = outcomes.get(key)?.kind;
    return kind === undefined || kind === "failed";
  });
  const settle = (key: string, outcome: Outcome) => setOutcomes((all) => new Map(all).set(key, outcome));

  const start = async () => {
    setBusy(true);
    setFailed(undefined);
    try {
      let chat: CarriedChat | undefined;
      if (carries) {
        try {
          chat = await call("threads.carry", { threadId: source.id });
        } catch (error) {
          setFailed(errorMessage(error));
          return;
        }
      }
      await Promise.all(
        due.map(async ([key, run]) => {
          settle(key, { kind: "starting" });
          try {
            settle(key, { kind: "started", threadId: await run({ prompt: said, chat }) });
          } catch (error) {
            settle(key, mayHaveRun(error) ? { kind: "unknown" } : { kind: "failed", why: daemonMessage(error) });
          }
        }),
      );
    } finally {
      setBusy(false);
    }
  };

  const servers: readonly { readonly name: string | undefined; readonly away: boolean }[] = [
    { name: undefined, away: false },
    ...(list?.servers ?? []).map(({ name, state }) => ({ name, away: state !== "ready" })),
  ];
  return (
    <Dialog
      isOpen
      title={source === undefined ? text.title : text.titleChat}
      onOpenChange={(state) => {
        if (!state && !busy) close();
      }}
      className="omfp-servers"
      data-testid="spread"
    >
      <TextArea
        rows={4}
        label={text.prompt}
        value={prompt}
        onChange={setPrompt}
        isReadOnly={busy}
        inputProps={{ "data-testid": "spread-prompt" }}
      />
      {source !== undefined && (
        <Checkbox isSelected={whole} onChange={setWhole} isDisabled={busy} data-testid="spread-whole">
          {text.whole(source.title)}
        </Checkbox>
      )}
      {!online ? (
        <p>{text.waiting}</p>
      ) : request.error !== undefined ? (
        <p role="alert">{errorMessage(request.error)}</p>
      ) : list === undefined ? (
        <p>{text.looking}</p>
      ) : (
        servers.map(({ name, away }) => {
          const key = name ?? "";
          return (
            <Target
              key={key}
              place={place}
              server={name}
              away={away}
              project={project}
              busy={busy}
              outcome={outcomes.get(key)}
              onReady={(run) =>
                setReady((all) => {
                  const next = new Map(all);
                  if (run === undefined) next.delete(key);
                  else next.set(key, run);
                  return next;
                })
              }
            />
          );
        })
      )}
      {prompt.length > MAX_PROMPT && <p role="alert">{strings.shell.handoff.size}</p>}
      {failed !== undefined && <p role="alert">{failed}</p>}
      <div className="omfp-dialog__actions">
        <Button variant="quiet" isDisabled={busy} onPress={close}>
          {text.close}
        </Button>
        <Button
          variant="primary"
          isPending={busy}
          isDisabled={!online || due.length === 0 || said.trim() === "" || prompt.length > MAX_PROMPT}
          onPress={() => void start()}
          data-testid="spread-start"
        >
          {text.start(due.length)}
        </Button>
      </div>
    </Dialog>
  );
}

/** One server: once ticked, its projects and accounts, the likely ones chosen; then how the start went there. */
function Target({
  place,
  server,
  away,
  project,
  busy,
  outcome,
  onReady,
}: {
  readonly place: Place;
  readonly server: string | undefined;
  readonly away: boolean;
  readonly project: string | undefined;
  readonly busy: boolean;
  readonly outcome: Outcome | undefined;
  readonly onReady: (run: Ready | undefined) => void;
}): ReactNode {
  const host = useHost();
  const actions = useThreadActions();
  const [ticked, setTicked] = useState(false);
  const [reached, setReached] = useState<Reached>();
  const [projects, setProjects] = useState<readonly Workspace[]>();
  const [workspaceId, setWorkspaceId] = useState<string>();
  const [accounts, setAccounts] = useState<readonly HarnessOption[]>();
  const [offer, setOffer] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const name = server ?? strings.shell.servers.own;

  useEffect(() => {
    if (!ticked) return;
    const there = place.reach(server);
    let current = true;
    setReached(there);
    setProblem(undefined);
    within(there.call("workspaces.list", {}), ANSWER_MS, text.silent(name)).then(
      ({ workspaces }) => {
        if (!current) return;
        setProjects(workspaces);
        setWorkspaceId((chosen) => chosen ?? likelyProject(workspaces, project)?.id);
      },
      (error: unknown) => current && setProblem(errorMessage(error)),
    );
    return () => {
      current = false;
      there.close();
      setReached(undefined);
    };
  }, [ticked, place, server, name, project]);

  useEffect(() => {
    if (reached === undefined || workspaceId === undefined) return;
    let current = true;
    setAccounts(undefined);
    setOffer(undefined);
    within(accountsOf(reached, workspaceId), ANSWER_MS, text.silent(name)).then(
      (found) => {
        if (!current) return;
        setAccounts(found);
        setOffer(found[0]?.offer);
      },
      (error: unknown) => current && setProblem(errorMessage(error)),
    );
    return () => {
      current = false;
    };
  }, [reached, workspaceId, name]);

  const account = accounts?.find((option) => option.offer === offer);
  const report = useRef(onReady);
  report.current = onReady;
  useEffect(() => {
    report.current(
      reached === undefined || workspaceId === undefined || account === undefined
        ? undefined
        : async (work) => (await startThere(reached, workspaceId, account, work)).id,
    );
  }, [reached, workspaceId, account]);

  const locked = busy || outcome?.kind === "started" || outcome?.kind === "unknown";
  return (
    <section className="omfp-spread__server" data-testid="spread-server" data-server={server ?? ""}>
      <Checkbox isSelected={ticked} onChange={setTicked} isDisabled={away || locked} data-testid="spread-tick">
        {name}
      </Checkbox>
      {away && <p>{text.away}</p>}
      {ticked && problem === undefined && projects === undefined && <p>{text.looking}</p>}
      {ticked && projects !== undefined && (
        <Select
          label={text.project}
          placeholder={text.chooseProject}
          items={projects.map(({ id, name: label }) => ({ id, label }))}
          selectedKey={workspaceId ?? null}
          isDisabled={locked}
          onSelectionChange={(key) => setWorkspaceId(key === null ? undefined : String(key))}
          data-testid="spread-project"
        />
      )}
      {ticked && accounts !== undefined && accounts.length === 0 && <p role="alert">{text.noAccounts}</p>}
      {ticked && accounts !== undefined && accounts.length > 0 && (
        <Select
          label={text.account}
          wrapOptions
          items={accounts.map((option) => ({ id: option.offer, label: profileName(option.identity) }))}
          selectedKey={offer ?? null}
          isDisabled={locked}
          onSelectionChange={(key) => setOffer(key === null ? undefined : String(key))}
          data-testid="spread-account"
        />
      )}
      {problem !== undefined && <p role="alert">{problem}</p>}
      {outcome?.kind === "starting" && <p role="status">{text.starting}</p>}
      {outcome?.kind === "failed" && (
        <p role="alert" data-testid="spread-failed">
          {outcome.why}
        </p>
      )}
      {outcome?.kind === "unknown" && <p role="alert">{text.unknown(name)}</p>}
      {outcome?.kind === "started" && (
        <div className="omfp-servers__row" data-testid="spread-started">
          <strong role="status">{text.started}</strong>
          <Button
            size="sm"
            onPress={() => {
              if (server === place.server) {
                host.window.set(SPREAD, undefined);
                actions.select(outcome.threadId);
              } else move(host, place, server, outcome.threadId);
            }}
            data-testid="spread-open"
            aria-label={text.openThere(name)}
          >
            {text.openButton}
          </Button>
        </div>
      )}
    </section>
  );
}
