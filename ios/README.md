# OMFP for iPhone and iPad

*AI-generated text: model Claude Opus 5.6 (claude-opus-5-6); reasoning effort unavailable (not exposed by the harness).*
*AI-assisted update (Several servers): model Claude Opus 5.6 (claude-opus-5-6); reasoning effort medium.*

A small app that asks for your omfp servers and shows them. It knows no server: who may enter is the server's to
say, and omfp then asks for its own token as in any browser.

## Several servers

Run `omfp pair` on a server and paste its link into the app; an address alone works too, and that server then asks for
its token. With two or more servers the app shows a switcher at the top. *Start work* there gives one task to any of
them, and *Continue on other servers* in a chat takes the chat along.

Each server has a web view with website data of its own (`Fleet.swift`), so no server's page can read another's key or
learn that it exists. The app carries work between them by asking each page through `window.omfpApp`
(`ui/packages/app/src/sdk/phone-app.ts`); a page can only ask it to open its forms. A server with an older omfp still
opens, and says that it needs an update before work can be started there from the form.

If a page does not lead to the list, turn on *Open the server list* for OMFP in iOS Settings.

## Signing in

If something in front of omfp sends people elsewhere to sign in, the app opens that page in the system's sign-in window
(`ASWebAuthenticationSession`), where passkeys work for any site. That window keeps its own cookies, so whatever began
the sign-in in the app must also finish it there. The server therefore ends a sign-in that it did not begin in this
browser by redirecting to

```text
omfp:///path?query
```

and the app opens `/path?query` on the server's own origin. For a sign-in that uses PKCE, the answer is useless to
anyone else: the verifier never leaves the app's cookies. With Caddy, for a callback at `/callback` whose state is in a
cookie named `state`:

```caddyfile
@app {
    path /callback
    not header Cookie *state=*
}
redir @app omfp://{uri} 303
```

## Build

```sh
just test       # the address and sign-in rules
just test-app   # the app's screens against two servers, in a simulator of its own
just simulator  # a debug build for the simulator
just archive 2  # a release archive with build number 2
```

`just upload` signs and sends the archive to App Store Connect. The app's record must exist there first, and three
variables name an App Store Connect API key: `ASC_KEY_PATH`, `ASC_KEY_ID` and `ASC_ISSUER`.
