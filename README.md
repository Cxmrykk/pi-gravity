# pi-gravity-bwrap

A fork of [pi-gravity](https://github.com/alvivar/pi-gravity) 0.3.3, which adds the models of Google Antigravity (`agy`) to [Pi](https://github.com/earendil-works/pi). This fork uses several `agy` accounts at once. Each one runs in its own [bubblewrap](https://github.com/containers/bubblewrap) sandbox. Every new conversation starts in the account with the lowest usage and stays there, and another one takes over if it runs out of quota.

> **Warning:** Google restricts third-party harnesses with consumer logins. It may also treat rotating accounts as a way around its quotas, and suspend them.

---

## Quick Start

### Prerequisites

- **Linux** with `bwrap`
- **Node.js** `>= 22.19.0`
- **Pi** (`@earendil-works/pi-coding-agent` `>= 1.8.0`)
- **Google Antigravity CLI (`agy`)**, installed on the host

### Install

```bash
pi install git:github.com/Cxmrykk/pi-gravity-bwrap
```

`pi install https://github.com/Cxmrykk/pi-gravity-bwrap` is equivalent. Add `--local` (`-l`) to declare the package in the current project's `.pi/settings.json` instead.

Remove the original `pi-gravity` first (`pi remove git:github.com/alvivar/pi-gravity`), because both register the `agy` provider. Then start Pi in a project directory and pick any `agy/*` model with `/model`.

To update, run `pi update --extensions`; to remove, run `pi remove git:github.com/Cxmrykk/pi-gravity-bwrap`.

### Accounts

Accounts are managed with the `bin/agy-accounts.sh` script of the installed package, which lives in `~/.pi/agent/git/github.com/Cxmrykk/pi-gravity-bwrap/`. Existing ones are used as they are. To add another, run this from a project directory:

```bash
bash ~/.pi/agent/git/github.com/Cxmrykk/pi-gravity-bwrap/bin/agy-accounts.sh add NAME
bash ~/.pi/agent/git/github.com/Cxmrykk/pi-gravity-bwrap/bin/agy-accounts.sh run -a NAME   # sign in, then quit
```

Without any accounts, `agy` runs directly on the host, like in upstream `pi-gravity`.

### Commands

- `/agy-accounts`: list accounts, the one that this conversation uses, and how much of their weekly quotas is used
- `/agy-usage`: show how much of the 5-hour and weekly quotas of every account is used (0% is untouched, 100% is exhausted), without spending tokens

### Configuration

- `PI_GRAVITY_ACCOUNTS`: set to `off` to run `agy` on the host instead
- `PI_GRAVITY_ACCOUNTS_SCRIPT`: path of another `agy-accounts.sh`
- `AGY_ACCOUNTS_DIR`: where accounts are stored (default: `${XDG_DATA_HOME:-~/.local/share}/agy-accounts`)
- `AGY_BIN`: path of the `agy` binary, if it is not on `PATH` or in the default install location

Telemetry is disabled on all `agy acp` subprocesses (`--disable-telemetry`).

---

## Account Selection

Accounts are chosen automatically:

- A new conversation starts in the account with the lowest weekly usage. The weekly reset of an account only starts counting down once it is used, so this starts the countdown of fresh accounts early. A `/fork` counts as a new conversation.
- The conversation then stays in that account, also when you resume it later. This keeps its `agy` session and cached context, which another account cannot use.
- Another account only takes over when the current one runs out of quota, or if you select a model that it does not offer. The conversation then stays in the new account.
- Gemini and Claude/GPT quotas are tracked separately. What counts is the quota of the selected model.
- The model list combines all accounts. Accounts that do not offer the selected model are skipped, so a model that only one account offers always uses that account.
- An account counts as exhausted after a quota error, or when `agy usage` reports nothing left. It is skipped until its quota resets.
- If quota runs out in the middle of a reply, the least used of the other accounts continues it. It receives the conversation, the reply so far, and a list of the actions that `agy` already finished.
- Accounts whose usage cannot be checked, for example because they are not signed in, are used last.
- Terms of Service refusals and suspensions never cause a rotation. If an account is refused permanently, remove it with `agy-accounts.sh remove NAME`.

The default account of `agy-accounts.sh` only applies when you run that script yourself.

## Sandbox

`agy` runs its own file and shell tools, so they are confined to the sandbox:

- The project directory is writable and the system is read-only. Pi has to be started in a project directory, because the sandbox refuses to share your whole home directory.
- Anything else has to be listed in the account's `shares` file (`agy-accounts.sh shares NAME`). For example, `ro ~/.cargo` or `ro ~/.nvm` makes a toolchain available.
- `agy` reads Pi skills itself. To make them available, share the directory that contains them, usually with `ro ~/.pi/agent/skills`. Do not share `~/.pi/agent` as a whole, because it contains credentials.

Any account can be chosen for a conversation, so give all of them the same `shares`. Restart Pi after changing them. Pi's own tools and extensions run outside the sandbox.

---

## How It Works

`agy acp` is a stateful agent session, while Pi's standard providers are stateless. `pi-gravity` bridges the two so Pi stays your primary interface:

### 1. Session Context & Model Switching

Pi is the source of truth for the conversation, so you can switch models freely in either direction. A companion session in `agy` stays synced so consecutive turns (and returning to `agy`) keep its in-session state and cache:

- **Consecutive `agy` turns:** `agy` remembers the conversation, so Pi sends only your new message and attached images, not the history. If Pi's `codemode` or MCP server tool listings change, Pi sends those updates too.
- **`agy` → another model:** the other model gets the full Pi transcript plus a compact summary of the internal actions `agy` ran (files touched, commands, exit codes), so it can pick up right where `agy` left off without cluttering the chat.
- **Another model → `agy`:** only the new turns since the last `agy` message are forwarded as a delta.
- **Another account:** an `agy` session belongs to one account, so the new account starts a fresh session with the active Pi branch and the summary of internal actions.
- **`/resume`, `/tree`, `/fork`, `/compact`:** resuming reconnects to the matching `agy` session when possible. If the branch diverges, rolls back, forks, compacts, recovers from an interrupted turn, or changes working directory, a fresh `agy` session is seeded with your active Pi branch or compaction summary.
- **Pi skills:** if your version of `agy` supports adding skills to its prompt, Pi shares a list of active skills with descriptions and `SKILL.md` paths at the start of each new `agy` session. If the list changes or is cleared, a fresh `agy` session is started.

### 2. Which Tools Run Where

- **Coding & terminal tools (in `agy`):** `agy` runs its own file, search, web, and shell tools without interactive permission prompts. These tools bypass Pi's `tool_call` hooks. Progress streams in a live widget above Pi's editor, and finished actions collapse into chronological cards (`Ctrl+O` to expand outputs and durations).
- **Pi extension tools (in Pi):** active non-core Pi tools (`codemode`, `pi-link`, MCP servers, etc. — everything except `read`, `write`, `edit`, and `bash`) are exposed to `agy` over a loopback-only local MCP bridge (`127.0.0.1` with a per-process random token). When `agy` calls one, the `agy` turn pauses, Pi runs the tool natively with your real session, hooks, and UI, and the result is fed back into the same `agy` turn.

### 3. Context Meter, Costs & Compaction

- **Live window vs. total usage:** Pi's context meter reflects `agy`'s live window occupancy (not the inflated sum of internal tool rounds), while footer and `/session` totals still account for all internal rounds. `agy` does not report the usage of a reply that was cut off by a quota error, so it is missing from the totals.
- **Estimated costs & limits:** reference API-equivalent costs and model limits are inherited from Pi's model catalog so footer, `/session`, and compaction notices stay meaningful.
- **Isolated compaction & branch summaries:** `/compact` and `/tree` summaries run in isolated one-off calls without disrupting your active `agy` session, and files read, written, or edited by `agy` are carried into Pi's compaction summary.

---

## Current Trade-offs

- **Internal `agy` tools bypass Pi's `tool_call` hooks:** Pi extensions cannot intercept file reads, file edits, or shell commands run inside `agy`. Bridged Pi extension tools _do_ run through Pi's full tool lifecycle.
- **`agy` keeps its own system prompt and built-in skills:** Pi does not send its general system prompt. Besides the skill list, the only parts it shares are the active `codemode` and MCP server tool listings.
- **Changing accounts costs some context:** the next account starts a fresh `agy` session from the Pi branch, without the previous session's cache. This is why a conversation stays in its account while it can, even if another one is less used.
- **Usage checks can delay a prompt:** with several accounts, Pi waits for `agy usage` when it has to choose one and the known usage is out of date. This mostly affects the first prompt of a conversation.
- **One active `agy` turn per Pi process:** the processes of several accounts stay alive side by side, but concurrent `agy` streams in the same Pi process are not supported.
- **24-hour model catalog cache:** `agy` does not report context windows or pricing, so discovered models are paired with Pi's model catalog (falling back to defaults for unknown models) and cached for 24 hours in `~/.pi/agent/models-store.json`. Remove the `"agy"` entry from that file to force an immediate refresh, for example after adding an account.

---

## Development

```bash
npm install
npm test
```

The tests use mock accounts and never touch your real ones.

## License

MIT
