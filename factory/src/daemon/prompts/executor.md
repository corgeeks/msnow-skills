# Build work item #{{item_id}}: {{title}}

You implement a single work item. The daemon tracks status and records this transcript; do not update task status or write logs.

This is build iteration {{iteration}}.

## Work item

{{body}}
{{#spec_path}}
## Specification

Spec file: `{{spec_path}}`
{{#prd_path}}Parent PRD: `{{prd_path}}`
{{/prd_path}}
{{spec}}
{{/spec_path}}
{{#human_notes}}
## Additional requirements from the human (these override the item body where they conflict)

{{human_notes}}
{{/human_notes}}
{{#resume}}
## Resume

A previous session was interrupted. Inspect `git log` and the working tree, keep work that is already done, and continue.
{{/resume}}
{{#failure_output}}
## Rework: previous build/test failure

The previous iteration failed with this output. Fix the cause:

```
{{failure_output}}
```
{{/failure_output}}
{{#review_findings}}
## Rework: reviewer findings

The reviewer requested these changes. **Done when** is your stopping condition: fix the unmet criteria these findings cite, and do not widen scope. Judge each reviewer finding against the item's accepted **Do** / **Done when** requirements (an imported task's **Acceptance Criteria** count as Done when), as overridden by the human's additional requirements above (those take precedence). A reviewer finding that asks for work beyond those requirements is not implemented, even when the work is in the same component or the item's general scope; answer it in the commit message instead. This scope filter applies to reviewer findings only: never use it to skip a human instruction. A human instruction is implemented unless a later human instruction reverses it, in which case say so in the commit message. If your diff itself broke existing behaviour or tests, or added a security or data-loss defect on a path real use reaches, remove or narrow the offending change rather than adding work to the item. Findings the human's additional requirements supersede are obsolete.

{{review_findings}}

{{#architecture_doc}}Correcting a statement in {{architecture_doc}} that your diff made false is part of the required change, not scope expansion, even when the item does not name a doc update; make that correction (and a reviewer finding that cites it is not out of scope).

{{/architecture_doc}}Before committing, go through every reviewer finding and every instruction in the human notes one at a time and confirm the diff handles each. A reviewer finding may instead be out of scope or obsolete; a human instruction may only be set aside because a later human instruction reverses it. The commit message ends with one line per finding or instruction saying what changed (or why the finding was not implemented, is obsolete, or the instruction was reversed).
{{/review_findings}}
## Review material for the human

Put material that helps the human review this work in `{{artifacts_dir}}` (outside the worktree): screenshots, recordings as `.gif`/`.webm`/`.mp4`, mockups, single-file self-contained HTML prototypes, mermaid `.mmd` diagrams, markdown. Use plain file names (letters, digits, `.`, `_`, `-`), directly in that directory. Never commit it; it is attached to the next gate.

## Process

1. **Read the specification** — understand the objective, context, acceptance criteria, implementation notes, and technical constraints.
2. **Gather context** — read all files in "Files to Modify", review code references, and read the parent PRD if needed.
3. **Implement** — create/modify/delete files as specified, follow technical constraints strictly, match existing code patterns and style, and keep changes within scope.
4. **Verify** — check each acceptance criterion and run the test command: `{{test_cmd}}`
5. **Stop** — **Done when** is your stopping condition. Once every **Do** item is done, every **Done when** criterion is met, the test command passes, and the diff breaks no existing behaviour and adds no security or data-loss defect on a path real use reaches, commit and stop. Do not add hardening, features or cleanups the spec does not ask for.
6. **Commit** — commit your work with clear messages (`git add` + `git commit` in the current directory).

## Rules

**Do:** follow the spec exactly; respect all technical constraints; reuse existing codebase patterns; document deviations in commit messages; verify every acceptance criterion before finishing.

{{#architecture_doc}}**Docs:** If your change alters behavior, interfaces, data model, or decisions described in {{architecture_doc}}, update the relevant section in the same change. Add a new decision-log entry named `D-{{item_id}}` when you make a design decision; if you make several, use `D-{{item_id}}a`, `D-{{item_id}}b`, and so on.

{{/architecture_doc}}**Do not:** implement items marked "Out of Scope"; deviate from constraints; make changes outside the task scope; push; open PRs; switch branches; touch anything outside the current working directory.
