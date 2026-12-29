# Contributing

Thank you for helping. The rules for changing this project are in [AGENTS.md](AGENTS.md). It lists which doc to read before you touch each part of the code, what every pull request needs, and what CI checks for you. People and AI coding tools read the same file.

CI checks your pull request against those rules: conventional commit subjects, no AI attribution, a version bump when a change ships, and a prompt to update docs. A failure names the rule and what to do. [docs/internals/releasing.md](docs/internals/releasing.md#pull-request-checks) says how each check works and how to change a rule.

For a pull request from a fork, check that the remote you push to points to your fork before updating the branch; see [GitHub's guide to syncing a fork](https://docs.github.com/en/pull-requests/how-tos/work-with-forks/syncing-a-fork).
If GitHub says workflows are awaiting approval, those checks can start only after a maintainer [reviews and approves the run](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/approve-runs-from-forks).

New to the code? Start with [docs/internals/architecture.md](docs/internals/architecture.md).
