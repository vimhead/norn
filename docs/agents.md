# Norn agents

A Norn agent is a workflow-managed session powered by the bundled, open-source and extensible [Pi coding agent](https://pi.dev). Pi supplies the agent implementation regardless of which [outer harness invokes Norn](cli.md#javascript-client-and-other-harnesses). Extensions, skills, and custom providers can customize these sessions; their loading and boundaries are described below.

The [Norn agent → saved file → analysis example](../examples/agent-then-analysis/README.md) is a complete two-session application. Agent outputs flow through a saved contract, not shared conversation history.

## Authoring types

Import Pi types used by Norn directly from the SDK:

```ts
import type {
  CreateAgentSessionOptions,
  EventBus,
  PromptOptions,
  ToolDefinition,
} from "@vimhead.dev/norn";
```

These are Pi's original types, not Norn-specific copies. Installing the SDK
installs its Pi dependency automatically; no separate Pi installation is needed.

## One prompt or a retained session

Destructure `agents` from the [workflow context](workflows.md#define-a-workflow). `agents.prompt({ label, cwd, models, prompt, response, ...sessionOptions })` creates a Pi session for one prompt and returns the value described by the response schema, including any codec transformations—not `{ response, raw }`. You do not need to dispose this one-prompt session. See [schema input/output types](schemas.md#codecs-and-inputoutput-types).

Both session creation and one-prompt calls require an absolute `cwd`; choose from the workflow's [paths](persistence.md#filesystem-boundaries) or supply another prepared directory. For follow-up turns in the same conversation:

```ts
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const agentSession = await agents.createSession({
  label: "implementation",
  cwd: paths.workspace,
  models: [
    { provider: "anthropic", id: "claude-sonnet-*" },
    { provider: "openai-codex", id: "gpt-5.5" },
  ],
  tools: ["read", "bash", "edit", "write"],
});
try {
  const implementation = await agentSession.prompt({
    prompt: task,
    response: implementationSchema,
    maxAttempts: 2,
  });
  const verification = await agentSession.prompt({
    prompt: JSON.stringify({
      task: "Verify the saved changes",
      implementation,
    }),
    response: verificationSchema,
    maxAttempts: 2,
  });
  const verificationPath = join(paths.workspace, "verification.json");
  await writeFile(verificationPath, JSON.stringify(verification));
  return run.complete({ data: { verificationPath } });
} finally {
  await agentSession.dispose();
}
```

`task` and both TypeBox schemas are capability-specific inputs in this fragment. [Provider setup](providers.md) is a prerequisite for Norn agents; detached execution cannot conduct an interactive login.

## Response contract and evidence

Norn adds `pi_workflows_agent_response` to the requested tools and supplies the schema and response instructions. If a turn omits that tool call, Norn requests finalization with only that tool active. Invalid or missing structured responses can be retried in the same session (`maxAttempts`, default 3). This is response-contract recovery, not a domain retry policy or a retry of every provider exception.

Successful results and raw attempts are written under `current/logs/agents/`; Pi session files live under `current/sessions/`. A schema-valid response establishes shape, not factual support, successful external effects, or task completion.

| Decision                                                                                                                                                                     | GOOD                                                                     | BAD                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| IF later work needs independent judgment, THEN create a fresh session and pass only its input/evidence contract. ELSE retain a session for conversation-dependent follow-up. | Analysis receives saved source and draft, not the author's conversation. | Call an author again and describe its self-review as independent.                     |
| IF a Norn agent claims a verifiable result, THEN verify the evidence before accepting it. ELSE preserve the uncertainty in the result.                                       | Check quotations against source bytes and command outcomes against logs. | Treat a schema-valid `passed: true` as proof that tests ran.                          |
| IF a result must survive a workflow transition, THEN save its content/ref using [persistence](persistence.md). ELSE keep it local to the active step.                        | Save a draft file, then pass its path to analysis.                       | Expect the next workflow to recover a local variable or an undisposed session object. |

## Custom tools

Both session creation and one-shot prompting accept Pi `ToolDefinition` objects through `customTools`. Each definition supplies a name, description, parameter schema, and execution function. Tools can close over files, services, or author-owned storage handles. The [state tools](../examples/shared-state/state-tools.ts) and [queue tools](../examples/coordinating-multiple-agents/queue-tools.ts) are complete example-owned factories.

`customTools` registers definitions; an explicit `tools` array selects enabled names across built-in, custom, and loaded extension tools. The response tool is always included. `tools: []` requests only that response tool, even when custom definitions are supplied. Omitting `tools` uses Pi's configured default tools (`read`, `bash`, `edit`, `write` when unconfigured), plus custom and extension tools.

```ts
const result = await agents.prompt({
  label: "lookup",
  cwd: paths.workspace,
  models: [{ provider: "anthropic", id: "claude-sonnet-4-5" }],
  customTools: [lookupTool],
  tools: ["read", lookupTool.name],
  prompt: "Look up the requested information and summarize it.",
  response: Type.Object({ summary: Type.String() }),
});
return run.complete({ summary: result.summary });
```

`lookupTool` is an author-provided `ToolDefinition` in this fragment. Custom tool names must be unique and must not collide with built-ins, the response tool, or already-loaded extension tools. Authors own tool dependencies and their cleanup, including when session creation fails; closing an agent does not close a database or delete stored data captured by its tools.

| Decision                                                                                                                                           | GOOD                                                                 | BAD                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| IF supplying an explicit `tools` list, THEN include each custom or extension tool name the agent needs. ELSE Pi's default selection applies.       | Register `lookupTool` and select `lookupTool.name`.                  | Expect `customTools: [lookupTool]` to bypass `tools: []`.          |
| IF tool closures contain per-agent state, THEN create fresh definitions for each agent. ELSE shared definitions can use a shared dependency.       | Create queue tools separately for each claim owner.                  | Reuse one owner's closures across competing workers.               |
| IF tool dependencies need cleanup, THEN retain ownership with `try/finally` around session creation and use. ELSE no cleanup wrapper is necessary. | Close an author-opened connection after the agent finishes or fails. | Expect a tool definition to provide automatic connection disposal. |

## Choosing a model

Both `agents.createSession` and `agents.prompt` require `models`: a non-empty ordered list of `{ provider, id }` references. Norn selects the first entry with a registered match and configured provider credentials. It resolves the list once per session, not per turn. If no entry qualifies, session creation fails with the reasons. Configured credentials do not guarantee provider access, and inference failures do not select another model.

Use an exact provider and either a pinned ID or one `*` in the ID. The wildcard matches one or more numeric components separated by dots or hyphens. Everything else is literal.

| ID                | Matches             | Excludes                            |
| ----------------- | ------------------- | ----------------------------------- |
| `claude-sonnet-*` | `claude-sonnet-4-5` | `claude-opus-4-5`                   |
| `gpt-5.*`         | `gpt-5.10`          | `gpt-5.10-mini`, `gpt-5.10-preview` |
| `gpt-*-mini`      | `gpt-5.1-mini`      | `gpt-5.1`                           |

The highest matching version in the provider's loaded catalog wins, not the most recent release by date. Components compare numerically (`5.10` beats `5.9`); a longer version wins after a shared prefix, then the lexically first ID breaks ties. Wildcards skip dated snapshots (`YYYYMMDD` or `YYYY-MM-DD`). Use an exact ID to pin a snapshot.

The [run manifest](persistence.md#filesystem-boundaries) records the selected entry as `requestedModel` and the concrete `{ provider, id }` as `model` in each `agent.spawned` event.

## Prompts, tools, and resource loading

Each session loads resources for its `cwd` and [Norn configuration](providers.md#norn-configuration). `thinkingLevel` is optional and uses Pi's configured default when omitted. Discoverable settings, skills, context files, and extensions can affect the session. It does **not** inherit the outer conversation or its in-memory tool registrations. Loaded extensions may change active tools; the requested tool list alone is not an adversarial restriction.

`systemPrompt` replaces the base prompt; `appendSystemPrompt` adds to resource-loader append content. Pi's default self-documentation block is absent with a custom base prompt. Context files and applicable skill advertisements can still be appended by Pi. Norn currently does not automatically inject a Norn authoring bootstrap.

| Decision                                                                                                                                                                                                                         | GOOD                                                                      | BAD                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| IF a custom-prompt Norn agent must author capabilities, THEN deliberately supply the matching documentation locations and authoring scope. ELSE keep authoring material out of a source-only assessor's supplied prompt.         | Author gets installed Norn references; assessor gets source and result.   | Inject the entire parent task and authoring manual into every agent. |
| IF strict evidence/tool isolation is required, THEN control the Pi resource environment and inspect the effective session, using an OS boundary for filesystem restrictions. ELSE describe this as conversation separation only. | Verify loaded context and active tools in a controlled agent environment. | Call `tools: []` plus a fresh session a filesystem sandbox.          |

Sources: [session API](../packages/sdk/src/api.ts), [agent runner](../packages/cli/src/internal/agents.ts), [response tool](../packages/cli/src/internal/agent-response-tool.ts). Filesystem semantics: [workspaces](persistence.md#filesystem-boundaries).
