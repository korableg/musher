# Contributing to Musher

[Русский](CONTRIBUTING.md) · [Musher overview](README.en.md) · [Guide](GUIDE.en.md)

Use Git and Bun 1.3.14 or newer. To match CI, install Bun 1.4.5 as pinned by `packageManager`
in the root `package.json`. Run commands from the repository root.

## Check a change

[CI](.github/workflows/ci.yml) runs **Project checks** on pull requests, pushes to the default
branch and manual runs from the Actions tab. Reproduce the Ubuntu job locally with these commands.

```sh
bun ci
bun run format:check
bun run lint
bun run typecheck
bun run test
bun run build
dist/musher --version
```

`bun ci` installs dependencies with a frozen `bun.lock`. If you change dependencies, update
the lockfile with `bun install` and commit it alongside `package.json`. Use `bun run format`
to apply Prettier fixes, including workflow YAML. Run `bin/musher --help` to use the CLI from source.

Some scenario tests require permission to listen on local Unix sockets. CI uses test doubles
and needs no provider logins, Codex CLI or live sandbox. To run the optional skills inventory
test locally, set `MUSHER_SKILL_TEST_TEMPLATE` to the name of a local Docker Sandbox template
with both `claude` and `codex` installed before running `bun run test`. Keep credentials and run
data out of commits.

## Bump the package version for each pull request

The **Package version** check reads the root `package.json` at the PR's base and head commits.
Both versions must be valid SemVer, and the head must have higher precedence. A prerelease sorts
before its corresponding release. Changing only build metadata (`+build.2`) does not count.

For a patch change, run the following command and include `package.json` in your commit.
Substitute `minor` or `major` when appropriate. The flag leaves commits and tags to you.

```sh
bun pm version patch --no-git-tag-version
```

After committing, compare the two refs locally. Replace `origin/HEAD` with the target branch
if needed. If another PR already landed with the same version, update your base and bump again.

```sh
git fetch origin
bun run version:check origin/HEAD HEAD
```

## Change the scenario protocol

Edit [scenario.proto](proto/musher/scenario/v1/scenario.proto). Run `bun run proto:gen` at the
project root to regenerate both `src/scenario/gen/` and `examples/hello/gen/`. Update the client,
the example scenario, tests and [scenario documentation](GUIDE.en.md#writing-a-scenario) together.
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
