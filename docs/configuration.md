# Configuration

mu reads pi's settings (models, sign-ins and preferences; see [pi's documentation](https://github.com/earendil-works/pi/tree/main/packages/coding-agent#readme)) and its own, in `~/.mu/agent/mu.json`. The desktop app's settings write to the same file, so anything you change there you can also change by hand, and vice versa.

mu reads only your own `mu.json`. A project can't change the judge, its endpoint or the modes, because the judge reads your messages.

## mu.json

```json
{
  "tiers": ["jev"],
  "modes": {
    "default": "active",
    "turn.continue": "shadow",
    "output.drift": "off"
  },
  "routes": {
    "browser.step": ["jev"],
    "memory.capture": ["mude", "jev"]
  },
  "judges": {
    "my-relay": {
      "type": "typesafe",
      "baseUrl": "https://relay.example.com/v1/systemone",
      "apiKeyEnv": "MY_RELAY_KEY"
    }
  },
  "features": {
    "admission": { "testLog": "rules" },
    "injection": { "tools": ["web_fetch", "web_search", "browse", "mcp__*"] },
    "ttsr": false
  },
  "writer": "anthropic/claude-haiku-4-5",
  "recordState": false
}
```

| Key | Meaning | Default |
| --- | --- | --- |
| `tiers` | The judges that answer, in order. A later judge answers only what the ones before it couldn't, because they failed or aren't trusted with that kind of question: `["mude", "jev"]` asks mude 1.0, on your Mac, and Jev when mude is down. An unsure answer stays with the judge that gave it. | `["jev"]` |
| `modes` | `default`, plus one entry per decision point: `active` (verdicts take effect), `shadow` (asked and logged, nothing changes) or `off` (not asked). | `{ "default": "active" }` |
| `routes` | Gives a decision point its own judges, in place of `tiers`. | none |
| `judges` | Your own named judges, added to the built-in ones. See [Judges](judges.md#your-own-judge). A judge's `profile.calibration` holds the measured curves its probabilities are read through ([Reading a judge's probabilities](judges.md#reading-a-judges-probabilities)), and its `concurrency` says how many requests it answers at a time ([A judge that answers one request at a time](judges.md#a-judge-that-answers-one-request-at-a-time)). | none |
| `features` | Per-feature switches and options: `false` turns a feature off, and an object overrides its options. Every feature and option is listed in [reference/features.md](reference/features.md). | Each feature's defaults |
| `writer` | `provider/model-id` of a small generative model for the things a judge can't do: writing the task frame and lessons. If empty, the session's model is used. | none |
| `recordState` | Keep each judge request in the ledger (the state and the questions, secrets redacted), not just the verdict. You need this to train a local judge on your sessions. Off by default because the states contain your content. | `false` |
| `mcp` | mu's own MCP servers: `{ "servers": { "<name>": { "command": … } } }`. Servers configured for Claude Code, Cursor and Codex are picked up too (`features.inherit`). | none |

If mu doesn't understand part of the file, that part falls back to its default and mu keeps running. If the file can't be parsed at all, mu reports it when a session starts and uses the defaults. An older `kyrn.json` is read only when there's no `mu.json`.

## Modes in practice

- 34 of the 41 points act from the start: `context.compact` and `output.drift` are off until you turn them on, `capability.disclosure` and `swarm.patch` are off, and `notify.routing`, `turn.drift` and `context.preload` are in shadow. With `capability.disclosure` off, packs and MCP servers stay hidden and the model opens one with `find_capability`; `"capability.disclosure": "active"` in `modes` has the judge open them again. To try out a judge, or a point you're unsure of, put the point in shadow mode, read the ledger (`mu ledger`, `/status` or the app's Judge tab), then set it back to active once its verdicts look right.
- `/mu mode <point> <off|shadow|active>` switches one point for the current session, and `/mu mode default shadow` switches all of them. To make a mode stick, put it in `mu.json`; the app's settings turn points on or off.
- `MU_JUDGE_MODE=shadow mu` sets the default mode for one run. `MU_JUDGE_MODE=off mu` runs mu's features on their fixed rules and asks no judge, which is the run to compare with when you want to know what the verdicts add.
- `mu ledger --tally` says, for each point, how often it was asked, how often its verdict was something else than what mu does with no judge, and what that cost ([Judges](judges.md#what-each-decision-point-costs-and-what-comes-of-it)).

Every decision point, with what it decides: [reference/decision-points.md](reference/decision-points.md).

## Permission modes

`/permissions` switches how much mu may do without asking: `full` (Full access), `judge` (Judge mode, the default), `judge-auto` (Judge + auto-allow) or `ask` (Ask first). Add `--here` to switch only the current conversation.

`judge-auto` judges as `judge` does, except that a step the judge is unsure of, can't read in full or doesn't answer in time runs without asking. Each such call is recorded in `permissions.approved` with `by: "unsure"`, so `/status` and the desktop Judge tab show what ran without a sure verdict. The safety gates still hold:

- Steps the judge calls `beyond` or `unrelated` still ask, and are refused in `mu -p` and `--mode json`.
- Commands flagged by `tool.risk` still run only on a sure yes; protected paths (`~/.mu`, the project's `.mu/`) and calls that would send a credential off the machine always ask.
- A command with `outside: true` under `features.confine` still asks when the judge is unsure.
- With no usable judge (auth or payment error, only untrusted judges, or judging turned off), `judge-auto` asks or refuses and says so once; it never falls back to allowing everything.

Calls that run without asking in `judge-auto` never count as your answers for `/evolve`. Subagents inherit the mode through `MU_PERMISSIONS`.

## Headless and CI flags

For one-shot runs (`mu -p`, `--mode json`) and interactive sessions, mu adds these flags (listed under `Extension CLI Flags` in `mu --help`):

| Flag | Effect |
| --- | --- |
| `--permission-mode <full\|judge\|judge-auto\|ask>` | Sets the session's initial permission mode, ahead of `MU_PERMISSIONS`, your saved `/permissions` default and `features.permissions.mode`. Accepts the same aliases as `/permissions`. |
| `--max-turns <n>` | Caps agent turns across the session (`n` must be a positive integer). Before the last allowed turn, mu steers a one-line warning to the model. If the model still calls tools after turn `n`, mu aborts the run, prints a line to stderr and exits with code `2`. A run that finishes within `n` turns exits `0`. |
| `--max-budget-usd <x>` | Caps session spend in USD (`x` must be a positive number), summed from each assistant turn's `usage.cost.total` plus subagent and watchdog-cut spend (`kyrn.usage`). At 80% of the cap, mu steers a warning to the model. Once spend reaches `x`, mu aborts the run, prints a line to stderr and exits with code `2`. |
| `--output-schema <file>` | Reads a JSON Schema file and registers a terminating `structured_output` tool whose parameters come from the schema. When the model calls it, mu validates the arguments and writes the JSON to `--output <file>`, or to stdout when `--output` is omitted. |
| `--output <file>` | Where `--output-schema` writes its JSON result (parent folders are created as needed). Requires `--output-schema`. |

An invalid flag value, a missing or unreadable schema file, or an unsupported schema keyword prints an error to stderr and exits with code `1` before any model request is sent.

`--output-schema` supports an object root (`"type": "object"`) with `properties`, `required`, `additionalProperties` (boolean or schema), `items`, the primitive types (`string`, `number`, `integer`, `boolean`, `null`), `array`, nested `object`s, `enum` and `const` (primitive values), type arrays such as `["string", "null"]`, and basic bounds (`minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minLength`, `maxLength`, `pattern`, `minItems`, `maxItems`, `uniqueItems`). Keywords outside that subset (`$ref`, `$defs`, `anyOf`, `oneOf`, `allOf`, `not`, `patternProperties`, `format` and others) fail loudly before the run starts.

```sh
mu -p --permission-mode judge-auto --max-turns 20 --max-budget-usd 1.00 \
  --output-schema verdict.schema.json --output verdict.json \
  "Review the staged diff and report whether it is safe to merge."
```

## Environment variables

Judges and modes:

| Variable | Effect |
| --- | --- |
| `MU_JUDGE` | Judges for this run, comma-separated: `jev`, `mude,jev`, `jev-opencode-free`, `classifier:<provider>/<model>`, `llm:<provider>/<model>`. `off` turns the kernel off. |
| `MU_JUDGE_MODE` | Default mode for this run: `off`, `shadow` or `active`. |
| `MU_WRITER` | `provider/model-id` for the writer model. |
| `MU_PERMISSIONS` | Permission mode for this run: `full`, `judge`, `judge-auto` or `ask`. |
| `MU_PASS_ENV` | Credential variables the agent's commands still get, comma-separated, such as `GH_TOKEN,NPM_TOKEN`. Every other variable whose name says it holds a credential (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`) and whose value looks like one is left out of the commands the agent runs and of the MCP servers in `mcp.json`, so a command or a server cannot read mu's own keys. Commands you type with `!` keep them all; a server that sets `"inheritEnv": true` gets them all. |

Keys for the hosted judges, each sent only to the service it belongs to (see [Judges](judges.md#hosted-jev)): `TYPESAFE_API_KEY`, `MU_JUDGE_OPENROUTER_API_KEY`, `AI_GATEWAY_API_KEY`, `OPENCODE_API_KEY`, `CLOUDFLARE_API_KEY` with `CLOUDFLARE_ACCOUNT_ID`, `MU_JUDGE_CLM_API_KEY`, and `MU_JUDGE_OPENAI_KEY` ([OpenAI's decision model](judges.md#openais-decision-model)).

`TAVILY_API_KEY` turns on [Tavily](https://tavily.com) for the web tools: `web_search` asks Tavily first and falls back to `features.web.search` and the built-in sources (on a bad key, a rate or plan limit, or a server error), and `web_fetch` asks Tavily's extract for a public page it could not reach or read itself. The key is read at each call, sent only to `api.tavily.com`, and never shown in results.

Time:

| Variable | Effect |
| --- | --- |
| `MU_TIME_BUDGET_S` | The run's time budget in seconds, counted from when mu starts. With it, a reply that's only thinking is cut off early enough to leave time for a retry, and the model is told how many minutes are left at 50% and 80% of the budget ([`features.deadline`](reference/features.md#deadline)). Benchmark harnesses set it from the task's timeout. Without it, nothing changes. |

The launcher:

| Variable | Effect |
| --- | --- |
| `MU_AGENT_DIR` | The agent folder, in place of `~/.mu/agent`. |
| `MU_NO_SETUP=1` | Never offer to set up a model on first launch. |
| `MU_LANG` | A language tag (`zh-CN`, `en`, `ja`…) for mu's own messages in a session: Chinese for `zh`, English for anything else. If it's unset, sessions use English, and `mu setup` follows your locale. The desktop app sets it to the app's language. |
| `MU_LINK_DIR` | Where `mu link` puts the `mu` command, in place of `~/.local/bin`. |
| `MU_CHROME` | The Chrome or Chromium binary the built-in browser uses on the command line. |

Every `MU_` variable is also read under its old `KYRN_` name.

mu also reads a `.env` file: `~/.mu/.env` for the npm package, or the repository's `.env` in a checkout. Lines are `KEY=VALUE`, and nothing in the file is executed. `mu setup` writes the Jev key there. Variables already set in your environment take precedence.

## Proxies

mu follows `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`. When `HTTPS_PROXY` isn't set, the desktop app also uses the system proxy settings (macOS network settings, Windows Internet settings). pi's `httpProxy` setting works as well.

## Per-feature options

Each feature's options, defaults and ranges are listed in a reference generated from the same manifest the app's settings use: [reference/features.md](reference/features.md). A name under `features` that mu doesn't have, an option a feature doesn't have, and a value of the wrong kind (`"enabled": "false"`, a number written as text) would do nothing as written, so mu says so when a session starts and lists them in `/doctor`. A value of the wrong kind is not used: the option keeps its default. Some that people often change:

| Setting | What it does |
| --- | --- |
| `features.admission.testLog` | `"rules"` folds exact repeats in test logs; `"jev"` adds goal-aware selection. Off by default. |
| `features.board.defaultOn` | Start every session with the plain-language board on. |
| `features.permissions.mode` | The permission mode for a new conversation, before you pick one. |
| `features.injection.tools` | Which tools' results are screened for prompt injection. |
| `features.continuation.maxNudges` | How many times per message a run that stopped short is sent back to work. |
| `features.swarm.models` | Model tiers that subagents can be routed to, cheapest first. |

## Hooks

Hooks are shell commands that mu runs at fixed points of a session. They can watch what happens, add context for the model, or stop a tool call or a prompt, without writing a TypeScript extension. The wire format follows Claude Code and Gemini CLI, so most hook scripts written for either work in mu unchanged.

Hooks are configured under `features.hooks` in `~/.mu/agent/mu.json`, keyed by event name:

```json
{
  "features": {
    "hooks": {
      "inheritClaude": false,
      "project": true,
      "timeoutMs": 10000,
      "PreToolUse": [
        { "matcher": "bash", "command": "~/.mu/hooks/no-force-push.sh", "timeoutMs": 5000 }
      ],
      "PostToolUse": [
        { "matcher": "edit|write", "command": "~/.mu/hooks/format.sh" }
      ],
      "Notification": [
        { "command": "osascript -e 'display notification \"mu needs you\" with title \"mu\"'" }
      ]
    }
  }
}
```

Each entry in an event's list takes:

| Field | Required | Meaning |
| --- | --- | --- |
| `command` | yes | The command line to run. It runs through `/bin/sh -c` (on Windows, `cmd.exe /d /s /c`) in the session's working directory. Event data never goes on the command line; it arrives as JSON on stdin. |
| `matcher` | no | A regular expression tested against the tool name, for `PreToolUse` and `PostToolUse` (`"bash\|write"`). Omit it, or use `"*"`, to match every tool. Ignored for the other events. |
| `timeoutMs` | no | How long the command may run before mu kills it and everything it started. Default `features.hooks.timeoutMs` (10,000 ms); held between 100 ms and 120,000 ms. |
| `name` | no | A short label for `/status`, `mu ledger` and warnings. Without it, mu uses the basename of the program (`no-force-push.sh`). Arguments are never recorded, because they can hold secrets. |

Claude Code's grouped shape is accepted too, in `mu.json` and when inheriting from Claude Code: `{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "…", "timeout": 30 }] }`, where `timeout` is in seconds. Only `command` hooks run; Claude Code's `prompt`, `agent` and `http` hooks are skipped.

Hooks from three places run, in this order:

1. **Yours**, from `~/.mu/agent/mu.json`.
2. **The project's**, from `.mu/settings.json` (top-level `"hooks"`) and `.mu/mu.json` (`features.hooks`), only when you trust the project (`/trust`). A project with only a `.mu/mu.json` needs an explicit `/trust` too. A project can add hooks; it can't turn off yours. Turn project hooks off everywhere with `"project": false`.
3. **Claude Code's**, from `~/.claude/settings.json`, only when `"inheritClaude": true`. Off by default: that file belongs to another tool, and its commands run only when you ask for them. Matchers inherited from Claude Code are case-insensitive, so `"Bash"` matches mu's `bash`. A project's `.claude/settings.json` is never read.

### Events

| Event | When it runs | What it can do |
| --- | --- | --- |
| `PreToolUse` | Before a tool call, ahead of mu's permission gate. | Block the call, or replace its input (`updatedInput`). A rewritten call is what the permission gate then judges. A blocked call never reaches the gate. |
| `PostToolUse` | After a tool call finishes. | Append context to the result the model reads. Exit 2 appends stderr as feedback, as Claude Code does. |
| `UserPromptSubmit` | When you send a message, before the model sees it. | Add context to the message, or drop it (you see the reason). |
| `SessionStart` | When a session starts, resumes or reloads. | Add context, given to the model with the session's first message. |
| `Stop` | When a run settles. | Advisory: output and exit codes change nothing. |
| `Notification` | When mu waits for your permission or an `ask_user` answer, and when a run settles. | Advisory: for desktop alerts, sounds or terminal notifications. |

### What a hook receives and returns

Every hook gets one JSON object on stdin:

- Always: `session_id`, `cwd`, `hook_event_name` (and `event`, the same value), plus mu's `permission_mode` (`full`, `judge`, `judge-auto` or `ask`) and `judge` (the active judge, such as `jev` or `mude>jev`). The environment also has `MU_PROJECT_DIR` and `MU_HOOK_EVENT`.
- `PreToolUse`: `tool_name`, `tool_input`, `tool_use_id`.
- `PostToolUse`: `tool_name`, `tool_input`, `tool_use_id`, and `tool_response` (`{ "text": …, "isError": … }`, cut at 100,000 characters).
- `UserPromptSubmit`: `prompt`.
- `SessionStart`: `source` (`startup`, `reload`, `new`, `resume` or `fork`).
- `Stop`: `aborted`, `stop_hook_active` (always `false`: mu's `Stop` is advisory and never starts another turn).
- `Notification`: `notification_type` (`permission_prompt`, `question` or `run_settled`) and `message`.

How mu reads the result:

| Result | Effect |
| --- | --- |
| Exit `2` | Blocks `PreToolUse` and `UserPromptSubmit`, with stderr (trimmed) as the reason. On `PostToolUse`, stderr is appended to the tool result as feedback. |
| Exit `0`, stdout `{"decision":"block","reason":"…"}` or `{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"…"}}` | Also blocks, with that reason. |
| Exit `0`, stdout with `hookSpecificOutput.updatedInput` (`PreToolUse`) | Replaces the tool call's input before the permission gate and the tool see it. |
| Exit `0`, stdout with `hookSpecificOutput.additionalContext` or `additionalContext` (`PostToolUse`, `UserPromptSubmit`, `SessionStart`) | Adds that context (up to 10,000 characters per hook). |
| Exit `0`, plain text stdout (`PostToolUse`, `UserPromptSubmit`, `SessionStart`) | Added as context, as Gemini CLI hooks write it. |
| Any other exit code, a command that won't start, a timeout, or stdout that starts with `{` but isn't a JSON object | mu warns once per hook and session and carries on. A broken hook never breaks a run. |

### Safety and observability

- Hook processes get `withoutCredentials(process.env)`: your model and judge keys (`OPENAI_API_KEY`, `TYPESAFE_API_KEY` and the like) aren't in their environment. `MU_PASS_ENV` applies here as it does to the agent's commands.
- Hooks run with your user's permissions, outside mu's write sandbox. Treat a hook like a shell alias: only configure commands you trust, and keep project hooks off in repositories you don't.
- Each run is recorded in the session as a `kyrn.hook` entry (event, short name, outcome `ok` / `blocked` / `timeout` / `error`, exit code and duration). `/status` shows a summary line and `mu ledger` lists each run.

### Examples

Block `git push --force` (`~/.mu/hooks/no-force-push.sh`, `chmod +x`):

```sh
#!/bin/sh
command=$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).tool_input.command??""))')
case "$command" in
  *"push --force"*|*"push -f"*)
    echo "Force-pushing is blocked here. Push to a new branch instead." >&2
    exit 2
    ;;
esac
exit 0
```

Format a file after `edit` or `write` (`~/.mu/hooks/format.sh`):

```sh
#!/bin/sh
file=$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).tool_input.path??""))')
[ -n "$file" ] && npx prettier --write "$file" >/dev/null 2>&1
exit 0
```

A desktop notification on macOS when mu waits for you or finishes (`~/.mu/hooks/notify.sh`, `chmod +x`, listed under `Notification` with `"name": "notify"`):

```sh
#!/bin/sh
message=$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).message??"mu"))')
osascript -e "display notification \"$message\" with title \"mu\""
```

On Linux, `notify-send mu "$message"` works the same way; in a terminal, `printf '\033]9;%s\007' "$message"` sends an OSC 9 notification.
