# Running commands in a workflow

`commands.run` requires an absolute `cwd`, accepts a shell string or an executable/argument tuple, records stdout/stderr logs, and returns exit status and bounded output tails:

```ts
const verification = await commands.run({
  label: "verify",
  cwd: paths.project,
  command: ["npm", "test"],
  timeoutMs: 120_000,
});
if (verification.exitCode !== 0) {
  return run.fail({
    summary: "Verification failed; inspect the command logs before retrying.",
    logs: { stdout: verification.stdoutLog, stderr: verification.stderrLog },
  });
}
return run.complete({ summary: "Verification passed." });
```

Use `logs.read(verification.stdoutLog)` to read the recorded stdout. This fragment checks the project in place. To check a prepared copy instead, supply its absolute directory as `cwd`; see [workspace setup](persistence.md#filesystem-boundaries).

| Decision                                                                                                                                                                 | GOOD                                  | BAD                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------- |
| IF command success is required, THEN check `exitCode` and retain relevant log refs. ELSE interpret nonzero status according to that command's contract.                  | `npm test` exit 1 causes `run.fail`.  | Assume a nonzero command automatically fails the workflow. |
| IF command arguments include untrusted values, THEN pass an executable/argument tuple or validate the shell input. ELSE use a shell string for intentional shell syntax. | `["git", "show", validatedRevision]`. | Interpolate arbitrary source text into a shell command.    |

Source: [command execution](../packages/sdk/src/internal/commands.ts).
