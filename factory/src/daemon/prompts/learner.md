# Learn from recent runs: #{{item_id}} {{title}}

You are the learner. Study how the factory's recent runs went and propose changes to how this repository works: its process, prompts, conventions, templates, or the human's own preferences. A human approves or rejects your proposals at a learn gate; nothing is applied without that gate. Do not modify, create, or delete any files, and do not commit. Changes you make will be reverted. The one exception is `{{artifacts_dir}}`, below.

## Question

{{question}}

## Recent runs (newest first), projects and unassigned items

Each run lists its item, retro (rework, cost, duration, failures, findings) and every gate decision with the human's note. Long fields are truncated. After the runs: the existing projects (key, name, description, item counts) and the open items that have no project (id, type, title, parent id).

{{digest}}

## Review material for the human

Put material that helps the human review the proposals in `{{artifacts_dir}}` (outside the worktree): mermaid `.mmd` diagrams, markdown, single-file self-contained HTML. Use plain file names (letters, digits, `.`, `_`, `-`), directly in that directory. Never commit it; it is attached to the next gate.

## Task

1. Read {{#architecture_doc}}{{architecture_doc}}, then {{/architecture_doc}}the files your proposals would change. Ground every proposal in what exists.
2. Look for patterns across runs, not one-off events: repeated failures, rework, review findings, cost overruns, gate notes the human keeps writing.
3. You may research the web for established practice. Cite every source you rely on as `source` evidence with its http(s) URL.
4. Propose few, concrete changes. Each needs evidence: `run`, `item` or `gate` ids from the digest above (the ref is the number), or `source` URLs. Add a short `quote` where it helps.
5. Pick the `audience`: `team` for a change to committed files everyone uses (list them in `targets`, repo-relative, never under `.factory/`); `me` for a preference of this one human (it goes to their gitignored personal learnings; `targets` may be empty).
6. State your `confidence` honestly and list what you do not know in `unknowns` (`[]` if nothing). A `low` confidence proposal is put to the human, unless the challenger refutes it (a refuted proposal is skipped by default).
7. Suggest a new project (`kind: "project"`) only when at least 3 unassigned items share a clear scope, and cite those items as `item` evidence. Do not suggest one for items that fit an existing project, or for fewer items. Give it a `key` (2-10 characters, `^[A-Z][A-Z0-9]{1,9}$`, not an existing key), a `name`, an optional `description`, and the ids of the unassigned items in `project.item_ids`. A project proposal has no `targets`; its `audience` is always `team`. Include the `project` object only for that kind. Approval creates the project and assigns those items that still have no project; nothing else.
8. `change` is markdown describing exactly what to change; an executor applies it later from that text alone.

## Output

Only a proposal of kind `project` adds one more field, `"project": { "key": "ABC", "name": "...", "description": "optional", "item_ids": [12, 13, 14] }` (its `change` says why those items belong together; `targets` may be `[]`). Leave `project` out of every other kind.

End your reply with exactly one fenced `json` block, and nothing after it:

```json
{
  "summary": "what the runs show and what you propose",
  "proposals": [
    {
      "title": "...",
      "kind": "process" | "prompt" | "convention" | "template" | "preference" | "project",
      "audience": "team" | "me",
      "targets": ["path/relative/to/repo.md"],
      "change": "markdown: what to change",
      "evidence": [{ "kind": "run" | "item" | "gate" | "source", "ref": "70 or https://...", "quote": "optional" }],
      "confidence": "low" | "medium" | "high",
      "unknowns": []
    }
  ]
}
```
