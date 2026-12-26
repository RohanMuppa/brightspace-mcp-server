// Some tests make git repositories of their own. They must not touch yours, or depend on your git settings. git
// tells whatever it starts, such as a hook or the command of `git rebase --exec`, which repository to work on, in
// variables like GIT_DIR. Tests that were started that way committed to the repository they were run in.
// Nor does git tidy up in the background after a commit, while the test already copies or removes the repository.
// 1 of 10 copies made on a busy Mac failed for that. This imports nothing from src/, like ledger-isolation.ts.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
});
