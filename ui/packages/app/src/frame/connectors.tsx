/**
 * T3-style blessed native connectors dialog (`:connect`, UI-2134): inspects locally installed Claude Code, Codex and
 * Antigravity CLIs via `harnesses.connectors` (no local paths leave the daemon), warns when a CLI is outdated and
 * hiding newer models, and connects them in one click via `harnesses.connect`.
 */

import { Button, Dialog, Icon } from "@omfp/kit";
import type { ConnectorStatus, ConnectTarget, HarnessAccess } from "@omfp/protocol";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { keyLabel } from "../keymap/keymap.ts";
import {
  CONNECTORS_OPEN,
  errorMessage,
  HARNESS_REVISION,
  registerCommand,
  reportError,
  reportSuccess,
  requestConnect,
  requestLogin,
  supports,
  useHost,
  useSupports,
  useWindowState,
} from "../sdk/index.ts";
import { strings } from "../strings/index.ts";

const text = strings.shell.connectors;

type LoadState =
  | { readonly kind: "idle" }
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly connectors: readonly ConnectorStatus[] }
  | { readonly kind: "failed"; readonly message: string };

/** Mounted once by the frame beside `<Login />`. Registers `:connect` and renders the blessed-connectors dialog. */
export function Connectors(): ReactNode {
  const host = useHost();
  const [open, setOpen] = useWindowState(CONNECTORS_OPEN);
  const [, setRevision] = useWindowState(HARNESS_REVISION);
  const [state, setState] = useState<LoadState>({ kind: "idle" });
  const [access, setAccess] = useState<HarnessAccess>("full");
  const [busy, setBusy] = useState<ConnectTarget | undefined>(undefined);
  const canLogin = useSupports("auth.login");

  const load = useCallback(() => {
    setState({ kind: "loading" });
    host.client.call("harnesses.connectors", {}).then(
      ({ connectors }) => setState({ kind: "loaded", connectors }),
      (error: unknown) => setState({ kind: "failed", message: errorMessage(error) }),
    );
  }, [host]);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  useEffect(
    () =>
      registerCommand(host, {
        id: "harnesses.connect",
        title: strings.shell.commands.connect,
        aliases: ["connect"],
        enabled: () => supports(host, "harnesses.connectors") && supports(host, "harnesses.connect"),
        run: () => requestConnect(host),
      }),
    [host],
  );

  const connect = (kind: ConnectTarget, label?: string) => {
    setBusy(kind);
    host.client.call("harnesses.connect", { kind, access }).then(
      ({ connectors }) => {
        setBusy(undefined);
        setState({ kind: "loaded", connectors });
        setRevision((n) => n + 1);
        reportSuccess(host, kind === "all" ? text.connectedAllToast : text.connectedToast(label ?? kind));
      },
      (error: unknown) => {
        setBusy(undefined);
        reportError(host, error);
      },
    );
  };

  const readyToAdd =
    state.kind === "loaded" ? state.connectors.filter((c) => c.ready && !c.connected) : ([] as ConnectorStatus[]);

  return (
    <Dialog
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) setOpen(false);
      }}
      isDismissable
      title={text.title}
      className="omfp-connectors"
      data-testid="connectors-dialog"
    >
      <div className="omfp-dialog__message">
        <p className="omfp-connectors__intro">{text.intro}</p>
        <div className="omfp-connectors__access" role="radiogroup" aria-label={text.accessLabel}>
          <Button
            size="sm"
            variant={access === "full" ? "primary" : "secondary"}
            onPress={() => setAccess("full")}
            data-testid="connectors-access-full"
          >
            {text.full}
          </Button>
          <Button
            size="sm"
            variant={access === "supervised" ? "primary" : "secondary"}
            onPress={() => setAccess("supervised")}
            data-testid="connectors-access-supervised"
          >
            {text.supervised}
          </Button>
        </div>
        {state.kind === "failed" ? (
          <p className="omfp-dialog__error" role="alert" data-testid="connectors-error">
            {text.failed(state.message)}
          </p>
        ) : state.kind !== "loaded" ? (
          <p className="omfp-login__loading" data-testid="connectors-loading">
            <Icon name="loader-circle" className="omfp-login__spinner" />
            {text.loading}
          </p>
        ) : (
          <ul className="omfp-connectors__list" data-testid="connectors-list">
            {state.connectors.map((connector) => (
              <li
                key={connector.kind}
                className="omfp-connectors__item"
                data-testid={`connector-${connector.kind}`}
                data-outdated={connector.outdated || undefined}
              >
                <div className="omfp-connectors__row">
                  <span className="omfp-connectors__head">
                    <strong>{connector.name}</strong>
                    {connector.version !== undefined && <code className="omfp-login__id">{connector.version}</code>}
                    {connector.connected ? (
                      <span className="omfp-login__mark" data-testid={`connector-connected-${connector.kind}`}>
                        <Icon name="circle-check" />
                        {text.connected}
                      </span>
                    ) : connector.ready ? (
                      <span className="omfp-connectors__ready">{text.ready}</span>
                    ) : (
                      <span className="omfp-login__note">{text.missing(connector.missing)}</span>
                    )}
                    {connector.outdated && (
                      <span className="omfp-connectors__warn" data-testid={`connector-outdated-${connector.kind}`}>
                        <Icon name="circle-alert" />
                        {text.outdated}
                      </span>
                    )}
                  </span>
                  {connector.ready && !connector.connected && (
                    <Button
                      size="sm"
                      variant="primary"
                      isPending={busy === connector.kind || busy === "all"}
                      isDisabled={busy !== undefined}
                      onPress={() => connect(connector.kind, connector.name)}
                      data-testid={`connector-connect-${connector.kind}`}
                    >
                      {text.connect}
                    </Button>
                  )}
                </div>
                {connector.outdatedHint !== undefined && (
                  <p className="omfp-connectors__hint omfp-connectors__hint--warn">{connector.outdatedHint}</p>
                )}
                {!connector.connected && connector.setupHint !== undefined && (
                  <p className="omfp-connectors__hint">{connector.setupHint}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="omfp-dialog__actions">
        {canLogin && (
          <Button
            variant="quiet"
            onPress={() => {
              setOpen(false);
              requestLogin(host);
            }}
            data-testid="connectors-pi-login"
          >
            {text.piFallback}
          </Button>
        )}
        <Button variant="quiet" onPress={load} isDisabled={state.kind === "loading"} data-testid="connectors-refresh">
          {text.refresh}
        </Button>
        {readyToAdd.length > 0 && (
          <Button
            variant="primary"
            isPending={busy === "all"}
            isDisabled={busy !== undefined}
            onPress={() => connect("all")}
            data-testid="connectors-connect-all"
          >
            {text.connectAll}
          </Button>
        )}
        <Button variant="quiet" onPress={() => setOpen(false)} kbd={keyLabel("Escape")} data-testid="connectors-close">
          {text.close}
        </Button>
      </div>
    </Dialog>
  );
}
