# Contributing to Musher

Use Bun 1.3.14 or newer and Git. From the project root, install locked dependencies and run the CLI directly.

```sh
bun install --frozen-lockfile
bin/musher --help
```

## Check a change

```sh
bun run typecheck
bun run lint
bun run format:check
bun run test
bun run build
```

The build produces `dist/musher`. Some scenario tests require permission to listen on local Unix
sockets. To include the optional skills inventory test, set `MUSHER_SKILL_TEST_TEMPLATE` to the
name of a local Docker Sandbox template with both `claude` and `codex` installed.
Keep credentials and run data out of commits.

## Change the scenario protocol

Edit [scenario.proto](proto/musher/scenario/v1/scenario.proto). Run `bun run proto:gen` at the
project root to regenerate both `src/scenario/gen/` and `examples/hello/gen/`. Update the client,
the example scenario, tests and [scenario documentation](GUIDE.ru.md#свой-сценарий) together.
Include both sets of generated files in the change. External scenarios need the matching schema.

## Update the Codex app-server protocol

[protocol_version.ts](src/provider/openai/protocol_version.ts) pins the Codex CLI version used for
the checked-in TypeScript bindings. The current version is `0.178.0`. Use the same CLI in your
sandbox template. The generator accepts `codex` from `PATH` or an explicit `CODEX_BIN`.

1. For a version upgrade, install the desired Codex CLI and update `CODEX_PROTOCOL_VERSION`.
2. Regenerate the bindings with the matching CLI and verify the result.

   ```sh
   codex --version
   bun run codex:gen
   bun run codex:check
   ```

3. Review the diff in `src/provider/openai/codex_protocol/`. Adapt the OpenAI provider and tests
   as needed, update the version and upstream references in [third-party notices](THIRD_PARTY_NOTICES.md)
   and this guide, then run the checks above.

To check the existing bindings without writing files, run only `bun run codex:check`.
