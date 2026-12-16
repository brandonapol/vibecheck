# Pre-commit Hook

vibecheck includes a pre-commit hook that enforces the two-phase commit protocol and protects configuration files. The installed script is a wrapper around `npx vibecheck check --hook`. That command loads config, reads the index, and applies `enforcement.agents` or `enforcement.unknown` (`block` rejects the commit, `warn` prints and allows it, `off` skips). A test that already exists on the protected branch cannot be edited in the commit, even alone. The hook is still a guardrail — see [Threat model](threat-model.md).

## What It Enforces

### Two-Phase Commit Protocol

A commit must contain **either** test files **or** implementation files, not both.

```
vibecheck: Two-phase commit violation

  A commit must contain EITHER test files OR implementation files, not both.

  Test files staged:
    src/feature.test.ts

  Implementation files staged:
    src/feature.ts

  Split this into two commits:
    1. Commit tests first:          git commit -m "test: ..."
    2. Commit implementation second: git commit -m "feat: ..."
```

This forces a clean separation: tests define the contract, implementation satisfies it.

### Config Protection

Config files (`vibecheck.config.ts`, `vibecheck.config.js`, `.vibecheck.config.*`) cannot be committed alongside implementation files:

```
vibecheck: Config protection violation

  Config files must be committed separately from implementation
  files. Config changes should be reviewed separately.
```

Config changes alongside test files are allowed.

### File Classification

| Pattern | Classification |
|---------|---------------|
| `*.test` / `*.spec` ending in `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts` | Test file |
| `__tests__/*` with those extensions | Test file |
| `*_test.go`, `*_test.dart`, or a path matching an enabled language's `testPatterns` | Test file |
| `vibecheck.config.{ts,mts,cts,js,mjs,cjs}`, `.vibecheck.config.*` | Config file |
| Tool configs (`vite.config.ts`, `playwright.config.ts`, `eslint.config.mjs`, `*.conf.js`), `*.d.ts`, dotfiles, and dot-directories (`.github/**`) | Ignored — always allowed |
| Application source files (`.ts`, `.mts`, `.tsx`, `.js`, `.mjs`, `.go`, `.dart`, `.py`, `.rs`, `.kt`, `.swift`, `.java`, etc.) | Implementation file |
| Everything else (`.md`, `.json`, `.yml`, etc.) | Ignored — always allowed |

The staged list uses `git diff --cached --name-only --no-renames`, so renaming a protected test still shows the old path. Protected paths on the base branch are resolved in a single `git ls-tree` call. `status`, `protected`, `audit`, and this hook use the enabled languages' test patterns. With no `languages` entry, that is the top-level list.

### Low-Friction Human Mode (`hooks.preCommit: 'agents'`)

Set `hooks: { preCommit: 'agents' }` in `vibecheck.config.ts` to enforce two-phase commits and protected-test checks locally **only** when an agent signal is detected (`agentEnvVars` such as `CLAUDECODE=1`, or `agentTrailers`). Local commits with no agent signal pass through without requiring `--no-verify`, while CI (`vibecheck check --base origin/main`) remains the strict enforcement boundary for every PR.

## Installation

The hook is installed at `hooks/pre-commit` in the vibecheck package. To use it:

### Manual Installation

```bash
cp node_modules/vibecheck-tdd/hooks/pre-commit .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit
```

### Via `vibecheck init`

```bash
npx vibecheck init
```

This installs the hook automatically. It also installs a `commit-msg` hook next to it.

## Commit message tags

Set `hooks.commitMsg` to `true` to append a phase tag while the message is being recorded:

- `[vibecheck:phase1]` when the commit stages test files and no implementation
- `[vibecheck:phase2]` when it stages implementation and no test files

A commit that mixes the two, or that changes only docs or config, is left alone. The tag is not added twice. With `hooks.commitMsg` left at its default `false`, the installed hook exits without editing the message.

```bash
cp node_modules/vibecheck-tdd/hooks/commit-msg .git/hooks/commit-msg
chmod +x .git/hooks/commit-msg
```

## What's Allowed

These commit patterns are **not blocked**:

- Test files only (Phase 1)
- Implementation files only (Phase 2)
- Non-code files alongside anything (README, package.json, etc.)
- Config files alongside test files
- Config files alone
- Empty commits

## Bypassing

!!! warning "Don't bypass the hook"
    `git commit --no-verify` skips all pre-commit hooks. This is a known limitation of git hooks. If you're using vibecheck in CI (recommended), the CI check will catch violations that slip past the hook.

The hook is a local safeguard. CI integration provides the enforcement backstop. See [CI Integration](ci.md).
