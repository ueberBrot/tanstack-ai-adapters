<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+ release. Add a tool name to select part of the graph. For example, run `vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use `vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

## Before You Finish

Run `vp check --fix --continue-on-error` to fix what it can and list every error left. Then run `vp run verify`. Change the code to satisfy a lint rule. Do not turn the rule off.

## Specs with spock

Specs live in `spec/`. Read `vp exec spock skill` before you write or change a `.spock` file. Run `vp run spec` after you change a protocol, a state machine, or its code. If a trace diverges from the spec, fix the code or the spec. Never weaken an invariant to hide a bug.

## Structure

- `packages/sandbox-native/src/` has one folder for each domain: `net/`, `sandbox/` (every platform) and `seatbelt/` (macOS only). Only the public entries, such as `Seatbelt.ts`, lie at its top level.
- Public modules have PascalCase names, internal ones camelCase. Do not add an `internal/` folder or a file that only re-exports.
- No test lies in `src/`. `test/` has the folders of `src/`, and a test has the name of its module: `test/net/policy.test.ts` tests `src/net/policy.ts`. A test of a whole sandbox lies in the domain it is mainly about.
- Programs that a test starts lie in `test/fixtures/`. Helpers are `*.test-utils.ts` files next to the tests that use them.
- A service is a `Context.Service` class. `SharedProxy` and `Locks` have a `static readonly layer`. Each platform provides its own layer for `Platform`.
- `sandbox/` imports at most types from a platform folder. What differs between platforms goes through `Platform`.

## Effect

Before you write or change Effect code, read `packages/<package>/node_modules/effect/AGENTS.md` and follow it.
