# Contributing

Thank you for helping. The rules for changing this project are in [AGENTS.md](AGENTS.md). It lists which doc to read before you touch each part of the code, what every pull request needs, and what CI checks for you. People and AI coding tools read the same file.

CI checks your pull request against those rules: conventional commit subjects, no AI attribution, a version bump when a change ships, and a prompt to update docs. A failure names the rule and what to do. [docs/internals/releasing.md](docs/internals/releasing.md#pull-request-checks) says how each check works and how to change a rule.

New to the code? Start with [docs/internals/architecture.md](docs/internals/architecture.md).

## Running the default tests locally

With dependencies installed, run `npm run build` and `npm run test:run`. No Brightspace login is needed. If you isolate the test process from the network, allow loopback for the local HTTP tests.

If you override the system temporary directory, check the resolved path first:

```sh
node -p "require('node:fs').realpathSync(require('node:os').tmpdir())"
```

Use a writable local directory with no dot-prefixed folder in the path. Download and sync tests exercise the real destination checks, so a temp directory inside `.cache` or `.worktrees` makes valid download fixtures look forbidden. Leave the operating system's default in place unless you need to override it.
