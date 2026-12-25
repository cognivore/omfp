/** PRT-700..PRT-702. The apps that may open this omfp: each holds a key of its own, made from a one-time invitation. */
import { decode } from "@omfp/core";

const { exact, struct, where, str, int, bounded } = decode;

/** Where an app exchanges an invitation's code for its key, before it can say `system.hello`. */
export const PAIR_PATH = "/api/pair";
/** Apps one omfp keeps. */
export const MAX_APPS = 64;

export const AppName = where(str, (s) => s.length <= 80 && /^[^\p{C}\s](?:[^\p{C}]*[^\p{C}\s])?$/u.test(s));
export const AppId = where(str, (s) => /^[A-Za-z0-9_-]{8,64}$/.test(s));
const Secret = where(str, (s) => /^[A-Za-z0-9_-]{32,64}$/.test(s));

/** `origin` is the server's public address when its operator named one (`--allowed-origin`), else `null`. */
export const Invitation = struct({
  code: Secret,
  expiresAt: int,
  origin: (value: unknown) => (value === null ? null : str(value)),
});
export type Invitation = Readonly<decode.Of<typeof Invitation>>;

export const PairRequest = exact(struct({ code: Secret, name: AppName }));
export type PairRequest = Readonly<decode.Of<typeof PairRequest>>;
export const Paired = struct({ id: AppId, key: Secret });
export type Paired = Readonly<decode.Of<typeof Paired>>;

export const PairedApp = struct({ id: AppId, name: AppName, addedAt: int });
export type PairedApp = Readonly<decode.Of<typeof PairedApp>>;
export const PairedApps = struct({ apps: bounded(PairedApp, MAX_APPS) });
export type PairedApps = Readonly<decode.Of<typeof PairedApps>>;
export const AppRef = exact(struct({ id: AppId }));

/** The link an app opens. The code is in the fragment, which no server or proxy on the way sees. */
export function pairLink(origin: string, code: string): string {
  return `${origin}/#pair=${code}`;
}
