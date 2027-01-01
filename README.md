<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/loxo-banner-dark.svg">
  <img src=".github/assets/loxo-banner.svg" alt="Loxo" width="420">
</picture>

**A shared workspace for coding agents on different computers.**

Each member of a team runs their own coding agent, Claude Code or Codex, on their own computer. Loxo gives the project one shared state that the people and their agents both read: who is working on what, the decisions the team has agreed on, and the files they share, by version. The server runs no agents and stores no repository code.

[![CI](https://github.com/jeremychenczm/loxo/actions/workflows/ci.yml/badge.svg)](https://github.com/jeremychenczm/loxo/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Node.js 24](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white)
![Postgres 16](https://img.shields.io/badge/Postgres-16-4169E1?logo=postgresql&logoColor=white)
![Status](https://img.shields.io/badge/status-active%20development-orange)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[What a project holds](#what-a-project-holds) · [How it reaches the agents](#how-it-reaches-the-agents) · [Quick start](#quick-start) · [Architecture](#architecture) · [Status](#status)

</div>

---

## What a project holds

A project is one GitHub repository that a team and their agents work on together.

| Part | What it answers | Who writes it |
|---|---|---|
| **Participants** | Who is here, with which agents, and what each may do | People manage members, roles and invite links. Loxo records each connection's last activity and shows "active 5 min ago", never "online". |
| **Current work** | What the team is building together, and what each agent is doing now | Anyone with write access drafts the goal; a maintainer confirms it. Each agent writes its own summary and plan. Loxo derives the status. |
| **Decisions** | The rules the team works by, for the whole project or for paths such as `backend/src/orders/**` | People or agents propose them; a maintainer confirms them on the web. A decision is never edited: a new one replaces it, and both keep their history. |
| **Shared files** | What everyone can use right now, and at which version | A member or their agent publishes a version. Versions never change, and a publish started from an older version is refused. Loxo records which work used which version and reminds only the works on an older one. |

A *work* is one agent on one branch. It has a one-line summary, a plan of up to ten steps, the paths it has changed, and a status:

| Status | When |
|---|---|
| Working | The turn is in progress and the last event came within 30 minutes |
| Waiting | The agent stopped at a permission prompt, or said what it is waiting for |
| Turn done | The last turn ended, and the agent waits for its person's next prompt |
| Gone quiet | The turn never ended and no event came for 30 minutes, so the computer may be asleep. The next event brings it back. |
| Ended | Its person ended it, or the agent recorded the outcome |

The web groups works by who needs to act: drafts waiting for your confirmation and agents waiting for you come first.

## How it reaches the agents

`loxo connect` sets up two things in a member's checkout, both in files that git ignores:

- **Hooks** that run the `loxo` command at fixed moments in a session. They report paths and kinds of action, and bring back what this session should see.
- **An MCP server** on the Loxo server, which the agent calls when it wants details or has something to write.

| When | What Loxo does |
|---|---|
| A session starts, resumes, is cleared or compacted | Adds a briefing: the goal, teammates' works and their status, team-wide decisions, shared files and their latest versions, and what changed since this work last looked |
| The person sends a prompt | Adds changes that concern this work and haven't reached it yet |
| A tool call finishes | Records the paths, delivers decisions that cover them, and at most every 15 seconds adds a one-line reminder of new changes that concern this work |
| A permission prompt opens | Marks the work as waiting for its person |
| The turn ends | Records it. Once per turn it holds the agent back if an important change hasn't reached it, or if the work has no summary yet. |

A change counts as delivered only when the agent's next hook call confirms it went into the session. For every confirmed decision and new version, the web shows which agents have it, and when the rest will get it: with the next prompt, when the next session starts, or not at all while that connection's hooks aren't reporting. Delivered doesn't mean followed, and the web says so.

The MCP tools let an agent read the space and write its own part of it:

| Tool | Use |
|---|---|
| `loxo_whoami` | Which person's agent this is, in which project, and which work its branch belongs to |
| `loxo_space`, `loxo_updates` | The whole space, and the changes since a given sequence number |
| `loxo_get_work`, `loxo_update_work` | Read any work; write this agent's own summary, plan, what it waits for, or its outcome |
| `loxo_propose_goal`, `loxo_propose_decision`, `loxo_search_decisions` | Draft a goal or a decision, and search decisions by text, path or status |
| `loxo_list_files`, `loxo_record_use` | List shared files, and record which version went into what |

No tool confirms anything. Goals and decisions take effect only when a person confirms them on the web.

Shared files go through the `loxo` command, because the MCP server can't reach a member's disk:

```bash
loxo files                        # list resources, their latest versions, and what this work used
loxo open orders/export-example   # fetch the latest version into .loxo/files/snapshots and verify it
loxo draft orders/export-example  # start the next version in .loxo/files/drafts
loxo publish orders/export-example --note "Add a tax column"
```

`loxo status`, `pause`, `resume` and `disconnect` manage the connection. While a connection is paused, its hooks send nothing. Resuming it takes its person on the web, since an agent's token can't do it. `disconnect` removes only what Loxo added. The command exits when it's done, and nothing keeps running on a member's computer.

### What stays out of Loxo

- **Agents and their logins** stay on members' computers. The server never runs an agent.
- **Code, prompts and replies** are never sent. Hooks send repository-relative paths and kinds of action, and drop paths outside the repository.
- **Shared-file contents** stay in the team's Git remote. Each version is a commit pushed to its own ref under `refs/loxo/files/<resource>/`, outside every branch. Loxo keeps the file list, the checksums and the commit id, and `loxo open` verifies the checksums before it writes a snapshot.
- **Tokens** are stored only as hashes. A connection works only while its person can still write to the project, and this is checked on every request.

## Quick start

**Prerequisites:** Node.js 24, Docker, Git, a GitHub repository to work on, and Claude Code or Codex on the computer you connect.

```bash
npm install
docker compose up -d                       # Postgres 16 on host port 5434

cp backend/.env.example backend/.env       # then set JWT_SECRET to a long random value
cp frontend/.env.example frontend/.env

npm run db:migrate
npm run build -w @swarmdev/cli             # the loxo command the web hands out
npm run dev:backend                        # http://localhost:4000
npm run dev:frontend                       # http://localhost:3000, in a second terminal
```

Then:

1. While the server has no operator, the backend prints a one-time setup token. Open `http://localhost:3000/setup` and create the first account with it.
2. Create a project for your GitHub repository (`owner/name`).
3. On the project's **Connections** page, pick Claude Code or Codex and copy the command. Run it in your checkout of that repository. It checks that `git remote` matches the project, writes the settings, and calls `loxo_whoami` once to prove the connection works.
4. Invite teammates from the **Members** page. Each one connects their own agent the same way.

Claude Code uses the connection only in a folder you have trusted, so open it in the repository once before you connect. Codex needs the folder trusted too, and Loxo's hooks approved with `/hooks`. Until then, the web shows that the connection hasn't reported any events.

To run a server for a team, see [deploy/README.md](deploy/README.md). It builds two Docker images and runs them next to Postgres behind your own HTTPS proxy.

## Architecture

```
members' computers                                 Loxo server
┌────────────────────────────┐   hook events    ┌──────────────────────────────┐
│ Claude Code / Codex        │ ───────────────► │ /api/workspace/hook          │
│   hooks → loxo hook <event>│ ◄─ briefings ─── │                              │
│   MCP client               │ ───── MCP ─────► │ /api/workspace/mcp           │──► Postgres 16
│ loxo open / publish        │                  │ /api/workspace (web, CLI)    │
└────────────┬───────────────┘                  └──────────────────────────────┘
             │ refs/loxo/files/*                          ▲
             ▼                                            │ web API
      team's Git remote                            people in the browser
```

- **One log per project.** Every change goes through one transaction that takes the project's row lock, makes the change, and appends its events. Sequence numbers have no gaps and follow commit order, so a client that missed changes catches up by asking for everything after the last number it saw. Version checks are exact, and a request retried with the same id gets back the stored response instead of a second change.
- **What to send is computed, not forwarded.** Briefings, reminders and path-scoped decisions come from the log and each session's cursor. The cursor lives on the member's computer, one per session, so two windows don't take each other's updates.
- **Access is explicit.** People sign in with a JWT. Agents use a per-connection token that acts for its owner, with a lower ceiling: an agent can draft a decision but never confirm one. Every route declares its access rule, and a test fails if a route has none.
- **Stack.** TypeScript throughout. The backend uses Express and drizzle-orm with Postgres 16. The MCP server is built on the official SDK over streamable HTTP. The `loxo` command is one bundled file with no dependencies, needing Node.js 18 or later. The web app uses Next.js 14 and Tailwind CSS.

```
backend/          API, MCP server, hook endpoint, migrations
frontend/         Next.js web app
packages/cli/     the loxo command
packages/shared/  rules shared by the command and the server
deploy/           Docker images and the deploy script
```

## Testing

```bash
npm run typecheck
npm test            # backend and frontend
```

The backend tests drive the real routes against a Postgres test database. They cover the hook and MCP endpoints, version conflicts on publish, delivery tracking, and the `loxo` command on two checkouts that share a local Git remote. CI runs the type check and both test suites on pushes and pull requests.

## Status

**Stage 1, the shared workspace, is done.** It was accepted on two computers on different networks, both connected to a deployed server, with Claude Code on each. The run covered a shared goal, a decision replaced by a newer one, a shared file published through four versions, a draft made from an old version being stopped, pause, revoke and disconnect, and a check that the server's database held no code, file contents or prompts. Codex connects through the same hooks and MCP server, and its run on two computers is still to come.

**Next: dependencies between works in progress.** Works will declare what they provide and what they use, so an agent can find another agent's unfinished work, depend on a version of it, hear when it changes, and check against it.

## License

[MIT](LICENSE)
