![Musher](assets/musher.png)
# A framework for running autonomous agents

You define the workflow and decide what agents can access.
Agents run commands on their own inside a Musher sandbox.

When the scenario needs your input, Musher shows a form in your
terminal. It saves a checkpoint after each step so you can resume
an interrupted run.

[Install from GitHub](#installation) · Git and Bun 1.3.14+
```sh
bun add -g github:korableg/musher
```

[Русский](README.md) · [Guide](GUIDE.en.md) · [MIT](LICENSE)

View this README as slides with `mdp -f -c README.en.md`.

---

## What Musher does

- **Autonomy and isolation.** Each run gets its own VM.
  Routine commands run without manual approval.

- **Provider choice.** Pick a provider and model for each role
  in the same workflow.

- **Context management.** Prompt templates and fresh sessions
  help reduce token usage.

- **Deterministic workflows.** Code defines the transitions.
  JSON Schema defines the structure of each agent's response.

- **Parallel execution.** Multiple agents work on the same task.

- **Live control.** Clarify requirements through the Supervisor
  and make decisions in terminal forms.

- **Failure recovery.** Musher keeps a journal and saves
  checkpoints so you can resume after a failure.

---

## How Musher talks to the workflow graph

Musher opens a bidirectional gRPC stream called `Run` to the
scenario process. The graph requests an action. Musher returns
the result over the same stream, and the graph picks the next step.

```text
Graph                           Musher
  │──── Run tests ───────────────→│
  │←─── Tests passed ─────────────│
  │──── Start code review ───────→│
```

- Use `exec` to run a command and `agents` to start agents.
- Use `git` to create a worktree, commit changes, or push a branch.
- Use `ask` to display a form and `say` to print a message.

You can write scenarios in any language that supports gRPC.
See the [Protobuf definition](proto/musher/scenario/v1/scenario.proto).

---

## Isolation with Docker Sandboxes

**One VM per run.** Musher creates a lightweight VM from a template.
It has its own Linux kernel. Agents and commands run inside it.
The graph and built-in Git operations run on the host.

**Working directory.** A scenario can use `git worktree` to give a
task its own branch and directory. Musher removes the VM when the
run ends. Changes to `rw` mounts persist on the host. Mounts marked
`ro` are read-only.

**Secrets.** Musher passes registered secrets through environment
variables and masks their values in the journal.

[Overview](https://docs.docker.com/ai/sandboxes/)

[Isolation](https://docs.docker.com/ai/sandboxes/security/isolation/)

---

## Agent responses with JSON Schema

JSON Schema gives the LLM a deterministic response format.
The scenario specifies the required fields, their types, and
constraints. Field values can vary from one call to the next.

**Validation.** Musher sends the schema to the provider and checks
the agent's response. If validation fails, the run stops at the
current step.

**The graph** receives validated JSON. It uses the field values
to choose the next step and pass data to other agents.

**In the terminal,** Musher shows the agent's text by default.
Set `scenario_presentation = true` to hide the final JSON response.

The scenario chooses what to show the user. It sends a message
with `say` or a form with `ask`. Musher renders both in the
terminal with Markdown support.

---

## The Supervisor and the message bus

The **Supervisor** is an agent with access to the current step and
the run journal. It sends instructions to one or more agents over
the message bus. The graph controls transitions between steps.

```text
You ↔ Supervisor → Message bus ┬→ Coding agent
                               └→ Review agent
```

- “Why did the code need changes?” It answers from the journal.
- “Add a test for empty input.” It tells the coding agent.
- “Keep the API backward compatible.” It passes this requirement
  to the scenario for subsequent steps.

Each active agent has its own message queue. Start a message with
`@name` to reach an agent directly, even without a Supervisor.

---

## Run journals in SQLite

Musher records events in order, including agent prompts and
responses, commands with exit codes and the last lines of output,
form decisions, transitions between steps, and errors.

**Journals and checkpoints** stay on the host after Musher removes
the sandbox. The default database is `~/.musher/runs.sqlite`.

**Error history** shows which step failed, how many attempts it
took, and whether the step eventually succeeded.

```sh
musher status                # List runs
musher status ID --journal   # Show the summary the Supervisor sees
musher errors ID             # Show failures and retries
```

To export journal entries, use `--journal` with `--json`,
`--format csv`, or `--format md`.

---

## Parallel execution and failure recovery

A scenario can run agents in sequence or in parallel. Here, three
agents review the same patch at once.

```text
Review           First run     After musher resume
Security         Done          Saved response
Performance      Done          Saved response
Test coverage    Failed        New call
```

Musher saves each response as it arrives and writes a checkpoint
when the step finishes.

Run `musher resume ID` to continue from the interrupted step.
In this example, Musher calls only the third agent again.
Commands issued through `exec` during that step may run again.

---

## Agent context and skills

**Fresh sessions.** The scenario builds a prompt from a template
and selects the data the agent needs. To revise code, the agent
may need only the original task and the review comments. This
saves the tokens it would take to resend the conversation.

**Resuming a session.** If the agent needs details from a previous
discussion, the scenario passes the session ID in `resume`.

**Shared skills.** Bundle instructions, scripts, and examples with
a `SKILL.md` file. Assign the same skill to agents from different
providers. Musher keeps the same version throughout the run,
even when you resume after a failure.

---

## Controlling a run from the terminal or CI/CD

The graph requests a decision with `ask`. A developer in the
terminal or a script in CI/CD can answer the same form.

**In the terminal,** choose an action and leave a comment.
Use `--attach` to add a screenshot or log file to the task.

- Press `Esc` to pause and `Enter` to continue.
- Press `Ctrl+S` twice to skip a step if the scenario allows it.
- Use `Ctrl+T` to message an agent and `Ctrl+V` to paste a file.

**In CI/CD,** run Musher with `--jsonl`. Musher writes events to
standard output and reads form responses from standard input.

A script can send a draft back for revision in the Hello scenario.

```json
{"choice":"redo","comment":"Shorten the text to three lines"}
```

---

## Installation

Install Git and [Bun](https://bun.sh) 1.3.14 or later. Bun installs `musher`
globally so you can run it without cloning the repository.

```sh
bun add -g github:korableg/musher
```

Run `musher --version` to check the installation and
`musher --help` to list the available commands.

If your shell cannot find `musher`, add Bun’s bin directory
to `PATH` with `export PATH="$(bun pm bin -g):$PATH"`.

After configuring your graph, check your setup with [musher doctor](#musher-doctor).

---

## musher doctor

After configuring your graph, check the scenario and environment.

```sh
musher doctor
```

Musher uses the path from `--config` or, if omitted, `MUSHER_CONFIG`.
If neither is set, Musher reads `~/.musher/musher.yaml`.
If the path is a directory, Musher looks for `musher.yaml` inside it.

With `--scenario`, Musher checks only the config and graph descriptions.
The full check also covers `sbx`, network policy and provider settings.
Musher may ask the scenario for its environment and create a temporary VM.

```text
✓  Check passed
✗  Check failed. The command exits with code 1
!  Warning
·  Check skipped
```

Passing these checks does not guarantee access to the model API.

---

## Developing and testing scenarios

Set the scenario's command and parameters in `musher.yaml`. For one run,
use `--set` to override a parameter or `--route` to change a transition.

For development and CI, use `musher doctor --scenario`. It validates
the config, starts the scenario and requests graph descriptions via
gRPC `Describe`. You don't need `sbx` or provider credentials.

**Dry runs.** With `--dry-run`, Musher reads agent responses and
command results from `musher.dry-run.yaml`. Commands marked
`in_dry_run` still run in the sandbox.

After `bun install`, run [Hello](examples/hello/scenario.ts) from the project root.
This route ends the run after the first draft without the approval form.

```sh
route=write:done:goto=end
task="Write a note about code reviews"
bin/musher run --config examples/hello --dry-run --route "$route" "$task"
```

---

## Let's build Musher together

I created Musher as a factory for autonomous agents to help me
develop my own products.

I think Musher can automate almost any product development task.
If you find one it can't handle yet, tell me about it in
[GitHub Issues](https://github.com/korableg/musher/issues).

**I welcome contributions.** Share your scenarios, suggest ideas,
or open a pull request to improve the code or documentation.

[How to prepare a pull request](CONTRIBUTING.en.md)
