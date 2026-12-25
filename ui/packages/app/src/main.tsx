/**
 * The web app's entry: the access token (UI-002), one client over the page's own origin, the host with per-frame
 * snapshots (UI-012), and the frame; or, at `/kit`, the component gallery (UI-173). A browser's window registers the
 * service worker, which shows its notifications where `new Notification` cannot and the daemon's pushes (UI-1013);
 * the desktop app's window does not. Styles: the kit's tokens, its built-in themes
 * (UI-510) and components, then the app's and the widgets' own (all token-driven, UI-091), each followed by its boring
 * skin (UI-794); the daemon's user theme comes last (`/theme.css`, see `theme/theme.ts`).
 */

import "@omfp/kit/tokens.css";
import "@omfp/kit/themes.css";
import "@omfp/kit/kit.css";
import "@omfp/kit/boring.css";
import "./styles.css";
import "./widgets/chat/chat.css";
import "./frame/servers.css";
import "./boring.css";

import { type Client, connect, MOBILE_LIVENESS, webSocketConnector } from "@omfp/client";
import { hasNativeWebViews } from "@omfp/kit";
import { INDEX_TOPIC, SERVER_SOCKET } from "@omfp/protocol";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { TokenScreen } from "./frame/dialogs.tsx";
import { browserDoor } from "./frame/door.ts";
import { Frame } from "./frame/frame.tsx";
import { browserNotifications } from "./frame/notifications.ts";
import { browserPush } from "./frame/push.ts";
import { browserPlace } from "./frame/servers.tsx";
import { registerServiceWorker } from "./frame/service-worker.ts";
import { browserUpdates, keepDrafts, restoreDrafts } from "./frame/updates.ts";
import { onWake } from "./frame/wake.ts";
import { Gallery } from "./gallery/gallery.tsx";
import { isGalleryPath } from "./gallery/params.ts";
import { createHost, type OmfpHost, OmfpProvider, serverOf, serverStorage } from "./sdk/index.ts";
import { WORKSPACE_APP } from "./sdk/keys.ts";
import { applyLaunch, openApp } from "./sdk/launch.ts";
import { clearLaunchCache } from "./sdk/launch-cache.ts";
import { browserImporter } from "./sdk/modules.ts";
import { openModus } from "./sdk/modus.ts";
import { appAround } from "./sdk/phone-app.ts";
import { followPlace, restorePlace } from "./sdk/place.ts";
import { strings } from "./strings/index.ts";
import { OFFLINE_WIDGET_PREFIX } from "./view/offline-widget.ts";
import { appRoute, takeLaunch } from "./vm/launch.ts";
import { APP_ID_KEY, appName, redeem, takePairing } from "./vm/pairing.ts";
import { TOKEN_KEY, takeToken } from "./vm/token.ts";

/** The client name recorded as provenance. */
const CLIENT_NAME = "omfp/web";

/** The other server this window is on; `undefined` on the daemon's own. */
const server = serverOf(window.location.search);
/** What was typed and not sent waits for this server's next load in this tab. */
const tabStorage = serverStorage(window.sessionStorage, server);

/** `localStorage`, or none where the page may not use it (private mode). */
function pageStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

/** The WebSocket of the daemon that served the page, or its way through to another server (UI-2010). */
function socketUrl(server: string | undefined): string {
  const scheme = window.location.protocol === "https:" ? "wss" : "ws";
  const path = server === undefined ? "/api/ws" : SERVER_SOCKET + encodeURIComponent(server);
  return `${scheme}://${window.location.host}${path}`;
}

/** Read once per page: the code works once. */
const pairingCode = takePairing(window);
let answer: ReturnType<typeof redeem> | undefined;
function pairingAnswer(): ReturnType<typeof redeem> {
  answer ??= redeem(pairingCode ?? "", appName(navigator.userAgent), (path, init) => window.fetch(path, init));
  return answer;
}

function Root(): ReactNode {
  const [token, setToken] = useState(() => {
    const storage = pageStorage();
    const previous = storage?.getItem(TOKEN_KEY);
    const token = takeToken({ location: window.location, history: window.history, storage });
    if (token !== previous) {
      clearLaunchCache(storage);
      storage?.removeItem(APP_ID_KEY);
    }
    return token;
  });
  // Bumped on every submitted token, so the same token can be tried again.
  const [attempt, setAttempt] = useState(0);
  const submit = (value: string, id?: string) => {
    const storage = pageStorage();
    if (storage?.getItem(TOKEN_KEY) !== value) {
      clearLaunchCache(storage);
      storage?.removeItem(APP_ID_KEY);
    }
    storage?.setItem(TOKEN_KEY, value);
    if (id !== undefined) storage?.setItem(APP_ID_KEY, id);
    setToken(value);
    setAttempt((count) => count + 1);
  };
  const [pairing, setPairing] = useState<"working" | "failed" | undefined>(
    pairingCode === undefined ? undefined : "working",
  );
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    if (pairing !== "working") return;
    let shown = true;
    void pairingAnswer().then((answer) => {
      if (!shown) return;
      if (answer.kind === "paired") {
        submit(answer.key, answer.id);
        setPairing(undefined);
      } else {
        setProblem(answer.message ?? strings.shell.pairing.failed);
        setPairing("failed");
      }
    });
    return () => {
      shown = false;
    };
  });
  if (pairing === "working") {
    return (
      <main className="omfp-token" data-testid="pairing">
        <p role="status">{strings.shell.pairing.working}</p>
      </main>
    );
  }
  if (token === undefined || pairing === "failed") {
    return (
      <TokenScreen
        rejected={false}
        problem={problem}
        onSubmit={(value) => {
          setPairing(undefined);
          submit(value);
        }}
      />
    );
  }
  return <Connection key={attempt} token={token} onToken={(value) => submit(value)} />;
}

/** One connection with `token` while mounted; the token screen again when the daemon refuses it. */
function Connection({ token, onToken }: { token: string; onToken: (token: string) => void }): ReactNode {
  const [{ host, client }] = useState(() => openHost(token));
  useEffect(() => {
    host.frames.start();
    const release = host.topics.retain(INDEX_TOPIC);
    return () => {
      release();
      host.frames.stop();
      client.close();
    };
  }, [host, client]);
  const rejected = useSyncExternalStore(
    host.frames.subscribe,
    () => host.frames.getSnapshot().connection.kind === "unauthenticated",
  );
  useEffect(() => {
    const storage = pageStorage();
    if (rejected && storage?.getItem(TOKEN_KEY) === token) clearLaunchCache(storage);
  }, [rejected, token]);
  if (rejected) {
    return <TokenScreen rejected onSubmit={onToken} />;
  }
  return (
    <OmfpProvider host={host}>
      <Frame
        door={door}
        place={place}
        {...(updates === undefined ? {} : { updates })}
        {...(notifications === undefined ? {} : { notifications })}
        {...(push === undefined ? {} : { push })}
      />
    </OmfpProvider>
  );
}

function openHost(token: string): { host: OmfpHost; client: Client } {
  const client = connect({
    connector: webSocketConnector(socketUrl(server)),
    token,
    client: CLIENT_NAME,
    liveness: MOBILE_LIVENESS,
  });
  // For the page's life, as the client is.
  onWake({ window, document }, () => client.wake());
  const storage = pageStorage();
  // `#thread=`, `#workspace=`, `#view=`, `#prompt=`, `#modus=`: what the window opens on (`omfp desktop`, UI-214, UI-218); a
  // view's app (`/app/<workspace>/<view>`, `?full=1` for a full one) opens on its view at every load (UI-1008, UI-1021).
  const launch = takeLaunch({ location: window.location, history: window.history });
  const app = appRoute(window.location.pathname, window.location.search);
  const cacheStorage =
    storage === undefined
      ? undefined
      : {
          getItem: (key: string) => (storage.getItem(TOKEN_KEY) === token ? storage.getItem(key) : null),
          setItem: (key: string, value: string) => {
            if (storage.getItem(TOKEN_KEY) === token) storage.setItem(key, value);
          },
        };
  const importWidget = worker?.importWidget ?? browserImporter;
  const host = createHost(client, {
    ...(storage === undefined ? {} : { storage: serverStorage(storage, server) }),
    ...(app?.standalone === true ? { standaloneApp: app } : {}),
    importer: async (url) => {
      // A stale tab may still have the previous alias in memory after another tab changes the login.
      if (url.startsWith(OFFLINE_WIDGET_PREFIX) && storage?.getItem(TOKEN_KEY) !== token) {
        throw new Error("Offline widget is no longer available for this login");
      }
      return importWidget(url);
    },
    // The hints for a start without a connection are about this daemon, never about another server.
    ...(hasNativeWebViews() || server !== undefined
      ? {}
      : {
          browserStartup: {
            ...(app === undefined ? {} : { app }),
            ...(cacheStorage === undefined ? {} : { storage: cacheStorage }),
          },
        }),
  });
  openModus(host, { launch: launch?.modus, app: app?.view, session: window.sessionStorage });
  if (app !== undefined) {
    openApp(host, app);
  } else if (new URLSearchParams(window.location.search).get("standalone") === "1") {
    // A malformed standalone destination must not restore an unrelated conversation.
    host.window.set(WORKSPACE_APP, { viewId: "" });
  } else {
    // Without a thread or workspace to launch on, the window opens where the last one was (UI-1102); a view's app
    // never moves it.
    if (launch?.thread === undefined && launch?.workspace === undefined) {
      restorePlace(host);
    }
    if (launch !== undefined) {
      applyLaunch(host, launch);
    }
    followPlace(host);
  }
  restoreDrafts(host, tabStorage);
  return { host, client };
}

const container = document.getElementById("root");
if (container === null) {
  throw new Error("index.html has no #root");
}
// `/kit`: the component gallery (UI-173), without a connection.
const gallery = isGalleryPath(window.location.pathname);
// One service worker, notification port and push per page, whatever the connections (UI-1013). Insecure origins have
// no `serviceWorker`.
const worker = gallery
  ? undefined
  : registerServiceWorker({
      serviceWorker: "serviceWorker" in navigator ? navigator.serviceWorker : undefined,
      desktop: hasNativeWebViews(),
    });
const notifications = gallery ? undefined : browserNotifications(worker);
const door = browserDoor({ location: window.location, fetch: (url, init) => window.fetch(url, init) });
const place = browserPlace({
  server,
  location: window.location,
  keep: (host) => keepDrafts(host, tabStorage),
  pairedAs: () => pageStorage()?.getItem(APP_ID_KEY) ?? undefined,
  app: appAround(window),
  reach: (name) => {
    const token = pageStorage()?.getItem(TOKEN_KEY) ?? "";
    const client = connect({
      connector: webSocketConnector(socketUrl(name)),
      token,
      client: CLIENT_NAME,
      liveness: MOBILE_LIVENESS,
    });
    return { call: (method, params) => client.call(method, params), close: () => client.close() };
  },
});
// A browser has one push subscription and one build of the page: both belong to the daemon that served it. On another
// server that server's would replace the first and take the second for outdated.
const push = server === undefined ? browserPush(worker, pageStorage()) : undefined;
const updates =
  gallery || server !== undefined
    ? undefined
    : browserUpdates({
        document,
        location: window.location,
        history: window.history,
        storage: window.sessionStorage,
        takeOver: () => worker?.takeOver() ?? Promise.resolve(),
      });
createRoot(container).render(gallery ? <Gallery search={window.location.search} /> : <Root />);
