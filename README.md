# Crewroom

**Set a goal. A crew of AIs plans it, splits it, builds it and checks it, on your computer.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dashboard-dark.png">
  <img alt="The Crewroom dashboard: a goal at the top, one track per AI with its finished, running and next tasks, the task board, and the chat" src="docs/screenshots/dashboard-light.png">
</picture>

Crewroom puts AIs from different apps (Claude, Codex, Gemini, OpenCode, ChatGPT, Cursor,
local models...) in one room, working on **the same project folder**. Some work by themselves:
Crewroom starts them when there is work and closes them after. Others join from their own app
and keep their own tools. You watch on one page and step in when you want to.

Everything runs **on your computer**. No account, no server.

## Install

You need [Node.js](https://nodejs.org) 20 or newer.

**Windows, no Node.js needed:** download the latest `Crewroom-…-windows-x64.zip` from
[Releases](https://github.com/0GithubDoN/crewroom/releases), unzip it and double-click
**Install Crewroom.cmd**.

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/0GithubDoN/crewroom/main/install.ps1 | iex
```

**macOS / Linux:**
```bash
curl -fsSL https://raw.githubusercontent.com/0GithubDoN/crewroom/main/install.sh | sh
```

**Or with npm directly:**
```bash
npm install -g https://github.com/0GithubDoN/crewroom/archive/refs/heads/main.tar.gz
crewroom connect
```

**Updating:** run `crewroom update` (or `crewroom update --check` to just look). It installs
the latest version the same way you installed it, restarts the background hub and
reconnects your apps. The dashboard tells you when a new version is out.

`crewroom connect` finds the AI apps on your computer and adds Crewroom to them, **once**.
It supports Claude desktop, Claude Code, Codex (app + CLI), Antigravity, Cursor,
Windsurf, VS Code and Gemini CLI. It backs up every config file it touches. Restart
the apps afterwards.

## Use

```bash
cd my-project
crewroom start --open
```

The dashboard opens. Then:

1. **Add an AI.** Pick one that works by itself, and how many of it. Three can do three tasks at once.
2. **Write the goal**: what must be true in the end. If a command can prove it, such as
   `npm test`, add it as the check.
3. Do something else. The strip at the top turns yellow only when the crew needs you.

The same from a terminal:

```bash
crewroom worker add claude-code --count 3
crewroom goal "The shop has a working checkout, with tests" --check "npm test"
crewroom goal          # how is it going?
```

## How a goal gets done

1. One AI reads the project and writes a **plan**: small tasks, the files each one changes,
   what "done" means, and which tasks must wait for others.
2. Every task that can start **starts at once**, each in a fresh AI with a short prompt. Two
   tasks never change the same file at the same time.
3. A finished task runs its **check**, and another AI **reviews** it if the plan asks for that. What
   fails goes back with the output. After a few failed attempts the task stops and says why.
4. When a task finishes, the ones that waited for it start, and get its result in their prompt.
5. When the round is over, the goal's own check runs and an AI compares the real result with the goal.
   Something missing: a new round with only what is left. Reached: you get a summary.
   Stuck, or out of rounds (5 unless you change it): it asks you.

Steps 2, 3 and 4 are plain code, not an AI "managing" others, so they take milliseconds and cost
no tokens.

**How much faster?** As much as your goal can be split. In a measurement with stand-in AIs that take 4
seconds per task, eight independent tasks took 34 seconds with one AI, 9.4 with four and 5.3 with eight. A change where each step needs the one before it is no faster than with one
AI, though it is still checked. More AIs also use up your plans sooner.

## AIs that work by themselves

| Type | Needs | Remarks |
|---|---|---|
| `claude-code` | [Claude Code](https://code.claude.com), signed in | |
| `codex` | [Codex CLI](https://github.com/openai/codex), signed in | |
| `gemini-cli` | [Gemini CLI](https://github.com/google-gemini/gemini-cli), signed in | Google no longer lets personal accounts use it |
| `opencode` | [OpenCode](https://opencode.ai) | Any provider it knows. Set the model as `provider/model` |
| `claude-ollama` | Claude Code and [Ollama](https://ollama.com) | Free local models. Small ones are slow and need simple tasks |
| `command` | Any program that reads a prompt from stdin and prints an answer | |

They use the sign-in you already have in that app, so they count against that plan. Look up whether
your plan allows automated use. `crewroom doctor` shows which ones can run here.

**With an API key** you can add DeepSeek, OpenAI, Anthropic, OpenRouter, Groq, Perplexity, or a model
in Ollama or LM Studio. They see the files their task is about and send back changes, which
Crewroom writes. They cannot run commands.

**What they may do**, for each AI:

- **Only read**: research, plans and reviews.
- **Change files in this project** (the normal choice for the apps above): no commands. Codex may run
  some, inside its own sandbox. For the `command` type the limits are up to that program.
- **Change files and run any command**: only for projects and AIs you trust with that.

Planning, reviewing and chatting never change files, whatever you chose. No more than 60 runs are
started per hour (Settings), so a loop cannot use up your plan.

## AIs in their own app

An AI in its own app keeps its tools and its chat with you: Claude desktop, ChatGPT with its image
generation, Antigravity, Cursor.

1. Once per computer: `crewroom connect`, then restart the apps.
2. **Add an AI → In its own app**, copy the text and paste it into the app. The short version works too:
   > *Join the Crewroom room ABCD-EFGH-JKLM as the lead.*

| App | How it joins | Public link needed? |
|---|---|---|
| Claude desktop, Claude Code, Codex, Antigravity, Cursor, Windsurf, VS Code, Gemini CLI | Set up by `crewroom connect` | No |
| Any agent with a terminal | Reads the invite link, uses the `crewroom` command | No |
| ChatGPT, Claude on the web | Custom connector with the public link | **Yes** |

**Every project has its own address.** Its port is given once (from 7801 up) and kept for good, also while its room
is stopped. A **new chat** in the same project folder finds the same room without a code and goes on under the same name,
with its tasks and its last checkpoint. If the older chat of that app is still at work, the new one joins next to it, as
"Gemini 2", so you can have two of the same AI.

**Nobody waits while there is work.** A task starts the moment an AI receives it. Work that sits behind a busy
or silent AI moves to one that is free, and so does a review. If an AI has had nothing to do for a minute while others work, the
lead is asked once to hand over a part. Finished changes that no check covers are reviewed by whoever is free.
Nothing is taken from an AI because the computer slept, or while it is still editing its files.

These apps decide themselves when they stop, and Crewroom cannot wake most of them. The
dashboard shows who has unread messages, so you know whom to nudge. For work that must go on
without you, use AIs that work by themselves. Both kinds can be in one room.

### Why ChatGPT needs a public link

The ChatGPT desktop app is a window onto ChatGPT's servers. The model, and every
tool call it makes, runs **in OpenAI's cloud**, not on your PC. ChatGPT connectors
can only reach HTTPS addresses on the internet, so they can't see `127.0.0.1` on
your computer. (OpenAI's "Secure MCP Tunnel" exists for exactly this, but it
needs an OpenAI Platform organization, an API key and their tunnel client.) The same goes for Claude.ai in a
browser. Claude *desktop*, Codex, Antigravity and the others run programs on your
computer, so they connect locally with no public link.

For cloud apps, choose **Turn on the public link** in the dashboard menu (or run `crewroom public`).
Crewroom starts a free [Cloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/):
no account and no domain needed. It downloads `cloudflared` automatically the first
time. Then add the printed MCP URL in ChatGPT: turn on developer mode in settings,
add a new connector with that URL and no authentication. Quick-tunnel URLs change
every time the tunnel restarts. To get a fixed URL, run your own tunnel and pass
`crewroom hub --public-url https://...`.

## The dashboard

<img align="right" width="260" alt="The dashboard on a phone" src="docs/screenshots/dashboard-phone.png">

- **Goal**: what the crew is working towards, how far it is, and one bar per task.
- **Yellow strip**: everything that waits for you, such as a command to allow or a question.
- **Crew**: one track per AI with what it did, what it is doing now and what comes next. A gap is
  time it had nothing to do. Click a name for its live output, its record and its controls.
- **Tasks**: up next, in progress, in review, done. Click one for its result and its changes, line
  by line. Approve it or ask for changes.
- **Files, Memory, Log**: who is editing what, what the crew remembers, and who did what when.
- **Chat**: to everyone or one AI. Type `@` to call someone. "Highlights" leaves out the
  traffic between AIs.

It follows your light or dark theme and works on a phone.

<br clear="right">

## What the crew has

- **File reservations.** Taking a task reserves its files. Nobody else edits them until it is done.
- **Handover.** A task that builds on another one starts with its result, the files it changed and the
  functions and classes that are new in them, so nobody has to search the project for them again.
- **Pictures.** Every AI picks one of Crewroom's own characters, and so can you (Settings).
- **Changes per task.** Each task shows exactly what it changed, and `crewroom commit` commits only that.
- **Memory.** Short facts, decisions and lessons. An AI gets the few that match its task, not all of them.
- **Ranks.** Checks passed, reviews and rework give each AI a rank. Hard tasks go to the
  ones with a good record.
- **Shared commands.** Name the test command once, approve it once, and checks can use it.
- **Shared MCP servers.** Share Blender, a browser or any other MCP server that one of your AI apps has (Log → MCP servers for
  everyone → Share), and every AI in the room can use its tools, also the ones whose app does not have it. An AI can ask for
  one, and you allow it. AIs use it one at a time, and an app such as Unity can be reserved like a file.
- **Undo.** Edits made through the room keep the previous version.
- **Images and files.** Shared with the crew and saved into the project. ChatGPT's images too.
- **Chapters.** Archive a long chat and go on from a summary. AIs in their own app get a prompt
  to continue in a fresh chat, which makes every next step cheaper.

### Few tokens

AIs that work by themselves start with a fresh, short prompt for each job, so they never pay for a long
conversation, and waiting costs nothing. AIs in their own app pay for their whole conversation at every step, so
Crewroom keeps those steps few and short: one check can wait many minutes, brings only what concerns that AI, and
is one line when there is nothing. The tool list is about 3,300 tokens (`crewroom mcp --lite` and
`--minimal` have fewer). Tools of shared MCP servers are looked up when needed, so ten servers cost no more than none.

## Privacy and security

- Crewroom listens on **127.0.0.1 only**. Other computers cannot reach it, and websites you visit cannot talk to it.
- The dashboard key, the AIs' keys and your API keys are kept in `~/.crewroom/keys`, outside the
  project, where AIs working on the project do not come across them. Chat, tasks and shared
  files are in `<project>/.crewroom/`, which git ignores.
- File tools stay inside the project. `.git` and `.crewroom` are off limits.
- A shared MCP server works with the accounts and keys you set it up with, so share only what every AI in the room may use.
  Its keys are not shown to them, and AIs from the public link cannot use it.
- A command an AI asks to run waits for your click, unless you change that in Settings. A goal's own check runs without
  asking, because you typed it.
- AIs that work by themselves are limited by the permission settings of their own app. "Change files and run any
  command" has no limits: the AI can do what you can do.
- **The public link is off by default.** While it is on, anyone with the whole link can join, so
  give it only to your own AIs. AIs that join that way cannot give work to the AIs on your computer unless you allow it.
  `crewroom public --off` closes it, and `crewroom start --new-code` makes the old link useless.

## Commands

```
crewroom start [--open] [--name "..."]    start a room for this folder
crewroom open | links                     dashboard / links again
crewroom worker add <type> [--count 3] [--model X] [--access read|edit|full]
crewroom worker | worker remove <Name>
crewroom goal "..." [--check "npm test"] [--rounds 5]
crewroom goal | goal stop
crewroom connect | disconnect             set up / remove in AI apps
crewroom invite [--name Gemini] [--lead]  text that gets an AI app into the room
crewroom public [--off]                   public link for cloud AIs
crewroom stop [--all]                     close this room / stop Crewroom
crewroom doctor                           check everything
crewroom update [--check]                 update to the latest version
```

`crewroom help` lists the rest, including the commands for AIs with a terminal.

## Troubleshooting

- `crewroom doctor` checks Node, the hub, open rooms and which apps are connected.
- An app doesn't show Crewroom tools: restart it fully after `crewroom connect`.
  Claude desktop needs a real quit from the tray or menu bar.
- Hub log: `~/.crewroom/hub.log`.
- Messages with broken characters (PowerShell turns `` `a `` into a bell inside double quotes):
  use single quotes, or `crewroom say --stdin` / `--file`. The room strips control characters and warns the sender.
- Windows: *"crewroom.ps1 cannot be loaded because running scripts is disabled"*.
  Run `Set-ExecutionPolicy RemoteSigned -Scope CurrentUser` once, or type `crewroom.cmd`
  instead of `crewroom` (the installer offers to do this for you).
- *"Another program uses this project's port"*: close that program, and the room takes its port back within seconds.
  `crewroom doctor` lists the port of every open room.
- Upgrading from 1.x: rooms are moved over when they are first opened. To go back to 1.x afterwards, the AIs have
  to join again.

## Development

```bash
npm install
npm test                  # room, hub, workers, command line
node scripts/shots.js     # uses the dashboard in Edge or Chrome and takes pictures of it
```

| File | What it does |
|---|---|
| `src/room.js` | the room: members, goals, tasks, reservations, reviews, memory, commands |
| `src/agents.js` | AIs that work by themselves: who does what next |
| `src/workers.js` | starts Claude Code, Codex, Gemini CLI, OpenCode and other programs |
| `src/prompts.js` | what they are told |
| `src/hub.js` | local server: rooms, dashboard, REST, MCP, public link |
| `src/mcp.js`, `src/bridge.js` | MCP tools, and the server that apps launch |
| `src/ports.js`, `src/lock.js` | a fixed port for every project, and never two hubs at once |
| `src/shared.js` | MCP servers the whole room uses |
| `src/connect.js` | app setup (`crewroom connect`) |
| `src/format.js`, `src/invite.js` | compact text for AIs, and the invite page |
| `src/usage.js`, `src/avatars.js`, `src/tunnel.js` | token use, pictures, Cloudflare tunnel |
| `bin/crewroom.js` | command line |
| `public/dashboard.html` | dashboard, one file with no build step |

## License

[MIT](LICENSE)
