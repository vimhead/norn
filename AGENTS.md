# Repository direction

## What we are building

Norn is an SDK for harness-independent durable MCP applications for reusable agent capabilities. An agent should be able to discover an existing capability or author, exercise, repair, and retain a missing one while completing an ordinary task. We are developing that ability, not a fixed catalogue of workflows or a prescribed planner/reviewer architecture. Tasks that do not benefit from Norn can use ordinary tools.

## Why the model is Pi

Pi makes its own extension interfaces discoverable through a small block in its default system prompt pointing to installed documentation and examples. The agent reads the relevant material when needed and can extend Pi using its actual APIs. Optional task skills are a separate mechanism; a mandatory “use Pi” skill is not what provides this self-documentation.

Norn should have the same property across harnesses: a compact introduction leads to relevant, version-matched documentation and runnable examples, which lead to working capabilities. This keeps initial context small without limiting the agent to capabilities someone anticipated beforehand. We borrow this mechanism from Pi, not a requirement that every caller use Pi as its outer harness.

## Documentation ownership and structure

Documentation is user- and agent-facing. It teaches how to use Norn, not how Norn is implemented. Public APIs, inputs, outputs, and observable behavior belong in usage examples and references; internal call sequences, implementation mechanisms, and development rationale do not.

| Decision                                                                                                                                                                                                | GOOD                                                                           | BAD                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| IF documentation explains a capability, THEN show what the caller declares, supplies, invokes, and receives. ELSE remove text that only describes internal machinery.                                   | Show `workflowRefSchema`, a caller's reference, and `params.next({ result })`. | Explain which validation functions Norn calls internally or how its response collector processes values.                      |
| IF a feature or implementation change alters how a consumer uses Norn or what behavior they can rely on, THEN update the owning reference or example. ELSE leave user- and agent-facing docs unchanged. | Document a new callable workflow API or a changed input requirement.           | Add a docs section for a new internal helper, validation refactor, or serialization mechanism with no consumer-facing effect. |

Knowledge belongs to Norn and ships with the runtime that implements it:

- `README.md` is installation and navigation, not a second manual.
- [docs/README.md](docs/README.md) is the single capability index. Focused references own individual runtime and authoring topics; the index routes readers rather than repeating those references.
- `examples/` contains complete, runnable examples that demonstrate the contracts and can be copied, changed, and exercised.
- Public types and implementation define the APIs. Live MCP discovery describes the currently loaded project, rather than a documentation-time workflow catalogue.
- MCP server instructions point to `norn://docs/index`. Guides, examples and linked sources are MCP resources, not filesystem paths. Host adapters own prompt delivery.

This separation gives each fact one owner. It avoids a monolithic agent manual, duplicate topic maps, and an umbrella skill that becomes another source of Norn instructions. Host installation details and repository-maintainer guidance are not runtime capability references.

Documentation must match the executable actually invoked. Each application serves its SDK’s versioned resource bundle. Resource links work offline without a checkout or documentation cache. Updating the selected runtime therefore updates its knowledge without rewriting every integration.

## Adapters are host-specific delivery

The `packages/*-norn` adapters connect Norn to host mechanisms. A consumer binds an adapter to a named stdio server. The adapter connects to that application, asks it for the introduction, and delivers the result to the intended agent context. It does not assume that its own package or checkout is the runtime the user selected.

Almost everything Norn-specific is delegated to installed Norn: introduction content, asset resolution, version identity, command contracts, workflow discovery, execution, and recovery. An adapter only needs the host-specific mechanics required for what it exposes. The Pi adapter also registers the selected server in trusted projects.

Prompt delivery preserves the host's existing instructions and custom prompts without accumulating duplicate introductions. Session eligibility belongs at this boundary: making Norn available to an outer authoring agent does not authorize injecting authoring context into restricted delegates. Failures should surface as failures, not trigger a fallback to another installation's knowledge.

Adapters are installable integrations, not documentation assets. Their delivery must account for users who do not have the development checkout. This boundary lets multiple hosts share the same Norn behavior instead of maintaining separate implementations.

## Package boundaries

The SDK (including runtime and MCP) and the Pi, Claude Code, Codex and Cursor adapters are published separately. `packages/core` is a private, source-only workspace with no separate build or publication. Consumer builds bundle the core code they use.

| Decision                                                                                                                                              | GOOD                                                          | BAD                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| IF package separation would duplicate a constant, contract, or implementation, THEN extract the shared code into core. ELSE retain its current owner. | SDK and Pi adapter import one response-tool marker from core. | Copy the marker into the adapter to avoid a runtime dependency. |
| IF consuming private core code, THEN include it in the consumer's distributable build. ELSE keep normal dependencies explicit.                        | Packed SDK and adapter work without the core workspace.       | Publish imports requiring an unpublished core package.          |

## How we develop

Development follows a bounded working loop: identify an authoring or runtime limitation, inspect the relevant source and contract, implement the smallest missing behavior, exercise it, inspect its outputs, and repair it. The result should remain usable by another caller, not depend on the development conversation.

| Decision                                                                                                                                                                                                       | GOOD                                                                                                              | BAD                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| IF a change concerns a runtime contract, THEN change Norn and its owning reference/example. ELSE keep host-specific delivery in the adapter.                                                                   | Add a discovery contract once in Norn and consume it from a host.                                                 | Reimplement schemas, documentation lookup, or workflow state in each adapter.                        |
| IF validating agent orchestration or recovery, THEN let native Norn workflows own that execution and analyze saved artifacts. ELSE test the changed boundary directly.                                         | Exercise Norn agent → saved output → analysis and repair the affected phase.                                      | A cosmetic Norn wrapper around an independent coordinator, or orchestration added to a trivial task. |
| IF adding a test, THEN identify the supported behavior or required failure/isolation contract it protects. ELSE leave the suite unchanged.                                                                     | Verify usable docs from a standalone installation, effective prompt delivery, or recovery retaining earlier work. | Assert that a deleted feature stays absent, or create a benchmark framework for a bounded change.    |
| IF changing code, THEN run the [development checks](README.md#development) and exercise the affected behavior; use the full suite for runtime or packaging changes. ELSE validate the actual artifact changed. | Distinguish an offline SDK test, a detached application run, and an untested installation path.                   | Treat schema validity or passing staged examples as proof of task correctness or natural adoption.   |
