# Coding agents

A **Run agent** block hands a prompt to a coding agent CLI and lets it work in
the run's workspace. The block does not depend on one vendor: Claude Code,
Codex, OpenCode and Grok Build are built in, and a formula can bring any other
CLI as a custom agent. Blocks of one workflow can mix agents, for example
Claude plans and Codex reviews.

```yaml
steps:
  - id: implement
    type: agent
    with:
      provider: codex          # claude (default), codex, opencode, grok, or a custom agent
      model: gpt-5-codex       # optional, as the agent names it
      access: full             # full | edit | read-only
      prompt: Implement {{trigger.task.name}}
```

In the editor, the **Agent** setting of the block lists the built-in agents
and the workflow's custom agents:

![A Run agent block with Codex picked](images/agent-block.png)

Blocks of the older type `claude` still work: they are the same block with
`provider: claude` as the default, and their Claude-only settings
(`permissionMode`, `allowedTools`, `maxTurns`) keep working.

## How a block runs an agent

```mermaid
flowchart LR
    B["Run agent block<br/>steps/agent.ts"] -->|AgentRequest:<br/>prompt, cwd, model,<br/>access, session| P["Provider<br/>agents/&lt;id&gt;.ts"]
    P -->|command line,<br/>env, stdin| X["CLI process<br/>as the agent user"]
    X -->|stdout lines| R["Provider parser"]
    R -->|AgentEvents:<br/>text, tool, tool_result,<br/>session, result| B
    B -->|agent_text, agent_tool,<br/>agent_tool_result| L[(Run log)]
    B -->|output: result, sessionId,<br/>costUsd, turns, agent| O["{{steps.id.output}}"]
```

The block owns everything that is the same for every agent: which prompt to
send (see [PAUSE_BEFORE.md](PAUSE_BEFORE.md)), the folder, continuing a
conversation, the output folder note, logging and failing. A provider only
knows its CLI: how to build the command line and how to read its output.
The run log uses neutral events (`agent_text`, `agent_tool`, ...), each with
the agent's name, so the run page shows every agent the same way.

## Built-in agents

| `provider` | CLI | Headless command | Credentials (expose as a secret) | Hosts added to the allow list |
|---|---|---|---|---|
| `claude` | Claude Code | `claude -p --output-format stream-json` | `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` | `api.anthropic.com` |
| `codex` | OpenAI Codex | `codex exec --json -` (prompt on stdin) | `CODEX_API_KEY` (or `codex login` in the web shell) | `api.openai.com`, `chatgpt.com`, `auth.openai.com` |
| `opencode` | OpenCode | `opencode run --format json` | the key of the model provider you use, e.g. `OPENROUTER_API_KEY` | `models.dev`, `opencode.ai`, plus your model provider's host |
| `grok` | Grok Build | `grok -p --output-format streaming-json` | `XAI_API_KEY` | `api.x.ai`, `x.ai`, `accounts.x.ai` |

The image installs all four (see the `INSTALL_*` build arguments in the
Dockerfile to leave some out). `AUTOWORKER_CLAUDE_BIN`, `AUTOWORKER_CODEX_BIN`,
`AUTOWORKER_OPENCODE_BIN` and `AUTOWORKER_GROK_BIN` point at other executables.

Agent hosts are added to the egress allow list only for enabled workflows
whose blocks use that agent. A block whose agent is a template
(`provider: "{{trigger.agent}}"`) adds nothing, so list the hosts under
`environment.network.allow` yourself.

### What each agent gets from the formula

Every agent has its own config directory per workflow under
`/home/agent/workflows/<workflow id>/`, written before the first block of a
run, so workflows never share memory, MCP servers or logins. The same
variables are set in the web shell, so `codex login` there signs in that
workflow's Codex.

| | Claude Code | Codex | OpenCode | Grok |
|---|---|---|---|---|
| Config directory | `claude/` (`CLAUDE_CONFIG_DIR`) | `codex/` (`CODEX_HOME`) | `opencode/` (`OPENCODE_CONFIG_DIR`) | `grok/` (`GROK_HOME`) |
| Standing instructions | `CLAUDE.md` and the other memory files | `AGENTS.md`, a copy | `instructions.md`, a copy, listed in `opencode.json` | passed with `--rules` |
| Skills | `skills/<name>/SKILL.md` | copied to `skills/` | copied to `skills/` | not supported |
| MCP servers | `--mcp-config mcp.json` | `[mcp_servers.*]` in `config.toml` | `mcp` in `opencode.json` | not supported |
| Output folder note | `--append-system-prompt` | in front of the prompt | in front of the prompt | `--rules` |
| Continue a conversation | `--resume <session>` | `codex exec resume <thread>` | `--session <id>` | `--resume <session>` |

The copied instructions are the formula's `AGENTS.md` memory file when there
is one, otherwise `CLAUDE.md` as it is on disk now. MCP servers are written
in each agent's format from the one `mcpServers` object, with `${NAME}`
references filled in from the workflow's variables and exposed secrets.
Exporting a formula reads memory and skills back from the Claude directory
only; what another agent writes into its own directory is not exported.

### Access levels

`access` says how much the agent may do without asking. Nobody can answer a
question mid-run, so whatever an agent would ask about is refused.

| `access` | Claude Code | Codex | OpenCode | Grok |
|---|---|---|---|---|
| `full` (default) | `bypassPermissions` | `--dangerously-bypass-approvals-and-sandbox` | `--auto`, everything allowed | `--always-approve` |
| `edit` | `acceptEdits` | `--sandbox workspace-write` | edits allowed, commands denied | no flag (tools that need approval are refused) |
| `read-only` | `plan` | `--sandbox read-only` | edits and commands denied | no flag |

`full` is the default because the container is the sandbox (see
[SECURITY.md](SECURITY.md)). Codex's own sandbox needs kernel features that
containers often lack, so `edit` and `read-only` may fail there.

### Conversations

Each agent keeps one conversation per run, in the folder it started in. A
block continues the conversation of the last earlier block **with the same
agent** in the same folder (`continueSession`, default true). Claude and
Codex blocks in one run therefore keep separate conversations. The run
stores them in `context.agentSessions`; Claude's is also kept in
`context.claudeSessionId`, which cleanup and runs from before this change read.

## Custom agents

Any CLI that takes a prompt and works in the current folder can be added
under `environment.agents` and picked like a built-in agent:

```yaml
environment:
  agents:
    - name: gemini
      title: Gemini CLI
      command: gemini
      args: ["-p", "{{prompt}}", "--model={{model}}", "--output-format", "stream-json", "--yolo"]
      output: claude-stream-json
      egress: [generativelanguage.googleapis.com]
      env: { GEMINI_CLI_NO_RELAUNCH: "true" }
  runtimes:
    - { name: "npm:@google/gemini-cli", version: latest }
  secrets: [GEMINI_API_KEY]

steps:
  - id: implement
    type: agent
    with: { provider: gemini, prompt: "Implement {{trigger.task.name}}" }
```

| Field | Meaning |
|---|---|
| `name` | What blocks put in `provider`. Letters, digits, `_` and `-`; cannot be a built-in name. |
| `command` | The executable, found on the sandbox PATH. Install it with a runtime (as above) or a command block. |
| `args` | Arguments. `{{prompt}}`, `{{model}}`, `{{instructions}}`, `{{cwd}}` and `{{session}}` are filled in. An argument that uses an empty value is left out, so `--model={{model}}` disappears when the block sets no model. Without `{{prompt}}`, the prompt is written to stdin. Without `{{instructions}}`, the output folder note goes in front of the prompt. |
| `output` | `text` (default): every line is shown as output and the whole stdout becomes the result. Or the format of a built-in agent, for CLIs that copy it: `claude-stream-json`, `codex-json`, `opencode-json`. |
| `env` | Variables for this agent's process only. |
| `egress` | Hosts the agent must reach, added to the allow list. |

Custom agents can also be edited in the Environment tab:

![The custom agents section of the Environment tab](images/custom-agents.png)

A custom agent can continue conversations only when its `args` use
`{{session}}` and its output format reports a session id.

## Adding a built-in agent

1. Write `server/src/agents/<id>.ts` exporting an `AgentProvider`
   (`agents/types.ts`): `command()` builds the command line from an
   `AgentRequest`, `parser()` turns output lines into `AgentEvent`s and
   reports a `result` at the end, `homeEnv()` and `prepare()` give it its own
   config directory, `egressHosts` and `authVariables` describe what it needs.
2. Register it in `builtinAgents` in `agents/index.ts`, add its executable to
   `config.agentBins` and the Dockerfile.
3. Add parser and command line tests to `server/test/agents.test.ts`, with a
   fake CLI in `server/test/fixtures/` if it needs a run end to end.
4. Add a row to the tables above, and its label to `web/src/agents.ts`.
