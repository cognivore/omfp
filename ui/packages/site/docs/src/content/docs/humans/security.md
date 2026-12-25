---
title: Remote access and security
description: omfp is not meant to face the internet; reach it from other devices through a VPN, an SSH tunnel or an authenticating proxy.
sidebar:
  order: 4
---

**Do not expose omfp directly to the public internet.** Anyone who can reach the daemon and has its access token
can read or write files and run commands with your account's permissions, and use your model-provider logins.
Thread approval modes do not restrict clients authenticated with the daemon token.

## What protects the daemon

- The daemon binds to loopback (`127.0.0.1:7420`) by default, so direct connections must come from the same machine.
  Loopback limits where connections can come from; local clients still need the token.
- Browser windows, the desktop app and `omfp call` all authenticate with the same token. By default the daemon
  generates and keeps it in `<data>/token` (`~/.local/share/omfp/token` unless you change the data directory).
  The URL printed by `omfp daemon` passes it to the browser in `#token=…`. The browser saves it locally, strips it
  from the address bar and sends it in the first WebSocket message, not in the request URL. Do not share the original
  URL or paste it into logs or chats.
- The token does not expire. To revoke it, stop the daemon, delete `<data>/token` and restart the daemon. If you
  supplied `--token`, replace that value instead. Reconnect your clients with the new token.

## Reaching omfp from a phone or another computer

Leave the daemon on `127.0.0.1` and bring the other device to it through something that authenticates it first:

- **A VPN with a private proxy**: with Tailscale, `tailscale serve 7420` forwards to the loopback port and exposes
  the UI over HTTPS within your tailnet. Add the Serve URL's origin with `--allowed-origin`. A VPN alone cannot
  reach a service bound only to loopback.
- **An SSH tunnel** from the other computer: `ssh -N -L 7420:127.0.0.1:7420 you@your-machine`, then open
  `http://127.0.0.1:7420/#token=…` there.
- **A reverse proxy with real authentication** in front of the daemon (single sign-on, client certificates, an
  identity-aware proxy such as Cloudflare Access or oauth2-proxy), over HTTPS, forwarding to `127.0.0.1:7420`. Add the
  proxy's exact origin (scheme, host and port if non-default) with `--allowed-origin <origin>` so the daemon accepts
  its windows. This flag allows the origin; it does not authenticate clients or enable TLS.

Avoid `--listen 0.0.0.0:…` (or any public address) on a network you do not control, and never forward the daemon's
port on your router: the token alone would then stand between the internet and a shell on your machine.

## Working on another computer from your omfp

A window can also work on another computer that runs omfp, through the daemon you already use:

1. On the other computer, run `omfp link`. It prints that daemon's address and token. Only its user can read them, so
   having the link shows that you control that computer.
2. Give your daemon a way to it: HTTPS, or a tunnel that ends on its own loopback, such as
   `ssh -N -L 7421:127.0.0.1:7421 you@other` with the other daemon on port 7421. Use the same port at both ends, or
   start the other daemon with `--allowed-origin` for the tunnel's address.
3. Open **Machines** in the left column, give the computer a name and paste the link, with the address as your daemon
   reaches it.

Your daemon keeps the link in `<data>/machines.json`, readable by you alone. From then on whoever can open your omfp
can open that computer too, and widgets from its projects run in your window. Add only computers you trust. **Remove**
forgets the link and closes its windows. To revoke it on the other side, change that daemon's token as above.

## Agents and untrusted content

Agents read web pages, issues and files written by others, and that text can try to instruct them. Threads run
without asking for approval by default. Choose a stricter [approval mode](../concepts/approvals/) for a thread that
reads untrusted text, and consider [limiting its tools](../../agents/agent-tools/) when you create it. Approvals are
checks on agent tool calls, not a sandbox.
