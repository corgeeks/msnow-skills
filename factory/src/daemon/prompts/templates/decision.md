This item's deliverable is an architecture decision record (ADR), not code. `{{artifact_dir}}/README.md` holds its options draft (`Status: Proposed`), and the human has decided at the decision gate on the draft as committed in `{{draft_sha}}` (`git show {{draft_sha}}:{{artifact_dir}}/README.md`, even after you have changed the file). The option they chose and any feedback are their note in **From the human** above. With no note from the decision gate, the draft's Recommendation stands.

Turn the draft into the decision:

- Change the status line to `Status: Accepted`.
- Keep `## Context` and `## Options`, the rejected options included.
- Add `## Decision`: the chosen option, and the human's note.
- Add `## Consequences`: what follows from the decision, good and bad, and what it rules out.
Change nothing outside `{{artifact_dir}}/`. The factory checks for the `Status: Accepted` line, the `## Context`, `## Options`, `## Decision` and `## Consequences` headings, and that boundary; a failed check is a failed attempt.

This item ends at an Accept gate, not a pull request: once the check passes and the second opinion is answered, a human reads the record there. Accept keeps the folder as it is in the factory, outside the repository, where later items read it; nothing is committed to the base branch. Revise sends it back to you with a note.
