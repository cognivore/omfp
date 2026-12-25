/** The page inside the omfp app for iPhone and iPad (UI-2030..UI-2032): its forms for several servers are the app's. */

import { type ReactNode, useEffect } from "react";
import {
  type OmfpHost,
  SPREAD,
  useCommand,
  useHost,
  useSupports,
  useThreadActions,
  useWindowState,
} from "../sdk/index.ts";
import { type AppRequest, type PageForApp, pageForApp } from "../sdk/phone-app.ts";
import { strings } from "../strings/index.ts";
import { move, type Place } from "./servers.tsx";

const text = strings.shell.spread;

declare global {
  interface Window {
    /** Present while this page is connected with a key the server accepts. */
    omfpApp?: PageForApp;
  }
}

/** The app's form starts with this chat, named, and with the project it is in. */
function workFrom(host: OmfpHost, threadId: string | undefined): AppRequest {
  const thread = host.client.model.index.threads.get(threadId ?? "");
  const project = host.client.model.index.workspaces.get(thread?.workspaceId ?? "")?.name;
  return {
    kind: "work",
    ...(thread === undefined ? {} : { thread: { id: thread.id, title: thread.title } }),
    ...(project === undefined ? {} : { project }),
  };
}

export function PhoneApp({ place }: { readonly place: Place }): ReactNode {
  const host = useHost();
  const actions = useThreadActions();
  const [asked, setAsked] = useWindowState(SPREAD);
  const supported = useSupports("servers.list");
  useCommand({
    id: "servers.start",
    title: text.open,
    description: text.openDescription,
    aliases: ["spread"],
    run: () => setAsked({}),
  });
  useEffect(() => {
    if (asked === undefined) return;
    setAsked(undefined);
    place.app?.(workFrom(host, asked.threadId));
  }, [asked, setAsked, host, place]);
  useEffect(() => {
    if (!supported) return;
    const page = pageForApp({
      reach: place.reach,
      carry: (threadId) => host.client.call("threads.carry", { threadId }),
      go: (server, threadId) => {
        if (server === place.server) actions.select(threadId);
        else move(host, place, server, threadId);
      },
      label: strings.shell.header.profileName,
      key: place.pairedAs?.(),
      silent: text.quiet,
    });
    window.omfpApp = page;
    return () => {
      if (window.omfpApp === page) delete window.omfpApp;
    };
  }, [supported, host, place, actions]);
  return null;
}
