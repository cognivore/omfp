---
title: Workspaces and threads
description: A workspace holds the project. Each thread keeps its own conversation, harness and history.
sidebar:
  order: 1
---

*AI-assisted harness and session reference updates by OpenAI Codex (GPT-6). Reasoning effort unavailable.*

A **workspace** is a directory: every visible directory in the workspaces root (`~/.omfp`), plus each
`--workspace <dir>`. It holds whatever the work needs (repositories, notes, skills) and, in
`.omfp/init.ts`, what omfp looks like and does there. Threads normally run there. Checked Git delivery gives each task a separate worktree.

A **thread** is one conversation. It runs in its own host with the selected
[harness and account](../harnesses/). Pi, Codex, Claude Code and Antigravity each keep their own session.
Threads keep working when no window is open; the left column shows which are running, waiting for you, failed or
unread.

## Refer to another chat

In the message box, type `@@` or tap **@@**. Search for a word in a chat title, a workspace name
or part of a thread ID. The list shows recent chats first, then archived ones. Tap a match or press
Tab. You can keep writing, add a second reference or remove one before sending.

For example, type “Compare the plan in ”, pick a chat, then add “with the changes on this branch.”
The draft shows the chat title. The prompt includes a reference that omfp can open on this server.
Tap the title in a sent message to go back to the source.

To point to **one message**, use the chain icon beside the prompt or reply. Paste the link into
another chat at the same server address. The reference keeps the message target. To keep the web address
as written, paste with `Ctrl-Shift-V` or `Cmd-Shift-V`.

Pi can read these references. In an ordinary native chat with **OMFP tools**, the agent can use
`session_read` for the exact references you send in that turn. Both workspaces must allow its
profile. A message reference returns just that message’s text. For **Native tools only**, copy
the text you want the other agent to see.

## Child threads

In an ordinary Pi thread, the agent delegates with `task`. Each task becomes a **child thread** nested under its parent, running in
parallel in the same workspace. You can watch a child as it works; it is read-only unless the parent made it
interactive. When it ends, its last reply reaches the parent as a message (or through `task_wait`), and it is
archived. Children can start their own children up to `agents.maxDepth` levels (default 2).

```mermaid
flowchart TB
  parent["Thread: fix the release"]
  a["Child: fix the parser bug"]
  b["Child: update the changelog"]
  parent -->|task| a
  parent -->|task| b
  a -.->|result message| parent
  b -.->|result message| parent
```

A thread and its children share a `local://` folder for plans, notes and reports; an agent reads another thread's
transcript at `thread://<id>` and waits for one with `omfp_thread_wait`.

![Two subagents fixing two bugs in parallel, the plan beside them, and the agent asking before shipping](../../../../../../public/carousel/06-agents.webp)

In a [swarm](../swarms/), a waiting parent releases its slot. The daemon owns task delivery. Use
**Send guidance** for an open task. A read-only child can still change files. The label describes
who can send input through the window.

## MCP servers

A workspace's MCP servers come from its `.pi/mcp.json` (pi's project file), its `mcp.json`, its `.mcp.json` (Claude
Code's) and the servers its init files declare (`ctx.mcp.define`), then `<data>/pi-agent/mcp.json` for every
workspace; the first source naming a server wins. Pi threads get their tools as `mcp__<server>__<tool>`; widgets call
them through the daemon (`useMcp`, `useMcpTool`), with no thread running. The daemon keeps their OAuth logins in
`<data>/pi-agent/mcp-auth.json`; the `omfp:mcp` widget shows the servers and what a thread's session made of them.
