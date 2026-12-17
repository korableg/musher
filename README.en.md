# Musher

[Русский](README.md) · [MIT License](LICENSE)

Musher runs workflows that combine Claude Code or Codex agents, shell commands, Git operations
and human decisions. A scenario chooses the next step. Musher executes it and saves a checkpoint
so an interrupted run can resume.

The [Hello scenario](examples/hello/scenario.ts) asks an agent to write a note. You can approve
the draft, request a revision with a comment, or stop the run.

## Try Hello

You need [Bun](https://bun.sh/) 1.3.14 or newer, Git and a system with Unix domain sockets.
Clone the repository and run the example from the project root. Hello uses [recorded replies](examples/hello/musher.dry-run.yaml)
in dry runs, so this example needs no API keys or Docker.

```sh
git clone https://github.com/korableg/musher.git
cd musher
bun install --frozen-lockfile
export MUSHER_STATE_DIR="$(mktemp -d /tmp/musher.XXXXXXXX)"
bin/musher run --dry-run --config examples/hello "Write a note about code reviews"
```

The form uses Russian labels. Choose **принять** to approve, **переписать** to revise, or
**прервать** to stop. To try the same workflow without interacting with the terminal,
pipe a response into the JSON Lines interface. The final event has `"kind":"done"`.

```sh
printf '%s\n' '{"choice":"approve"}' |
  bin/musher run --dry-run --config examples/hello --jsonl "Write a note about code reviews"
bin/musher status --config examples/hello
```

If you interrupt a dry run, keep the same state directory and use
`bin/musher resume --dry-run --config examples/hello`. Both `bin/musher` and `bun run musher`
run the CLI from source. Use `bin/musher --help` for the command list.

## Configure a live run

A scenario can be any program that implements [ScenarioService](proto/musher/scenario/v1/scenario.proto)
over gRPC on a Unix socket. Pass a YAML file or its directory with `--config`. Relative paths
start at the configuration file's directory. This is a minimal Claude configuration for
`examples/hello/musher.yaml`.

```yaml
scenario:
  command: [bun, scenario.ts]
runtime:
  sbx:
    template: your-sbx-template
    pull: never
providers:
  anthropic: {}
```

1. Install Docker Sandboxes (`sbx`) and start its daemon. Prepare a local template containing the
   provider CLI and tools your scenario needs. Replace `your-sbx-template` with its name in
   [Hello's configuration](examples/hello/musher.yaml). With `pull: never` it must already be available locally.
2. For Claude, set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in your shell. For Codex, use
   [the OpenAI example](examples/hello/musher.sbx.yaml), replace `your-sbx-template` and both `your-codex-model` entries, and sign in
   with `mkdir -p ~/.musher/codex && CODEX_HOME=~/.musher/codex codex login`. Pass that file to `--config` for both commands below.
3. Run `bin/musher doctor --config examples/hello`, then
   `bin/musher run --config examples/hello "Write a note about code reviews"`. Live runs may incur provider charges.

## Trust and storage

Only use trusted scenarios and templates. The scenario runs on the host with your environment,
even in dry runs. Musher also runs Git on the host. Live agents and scenario commands share a
sandbox per run and can change files in writable mounts. An agent's read-only instructions
do not isolate it from other agents. Commands marked `in_dry_run` still execute in the sandbox.

Musher keeps checkpoints, journals, logs and attachments under `MUSHER_STATE_DIR` (default
`~/.musher`). Treat these as sensitive. The demo uses a temporary directory, so save its path
if you want to resume in a different shell. Keep state outside your repository.

## Development

Run `bun run test` for the test suite. See [Contributing](CONTRIBUTING.md) for builds, checks
and protocol generation, and [third-party notices](THIRD_PARTY_NOTICES.md) for bundled sources.

The [Russian guide](GUIDE.ru.md) covers the CLI, configuration, sandbox and
[writing a scenario («Свой сценарий»)](GUIDE.ru.md#свой-сценарий).
