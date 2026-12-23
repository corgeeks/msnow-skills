This item's deliverable is a design, not code. `{{artifact_dir}}/` holds the options draft: `README.md` and `option-<n>.svg|html|md`. The human has chosen at the design gate among the draft as committed in `{{draft_sha}}` (`git show {{draft_sha}}:{{artifact_dir}}/README.md`, even after you have changed the file). The option they chose and any feedback are their note in **From the human** above. With no note from the design gate, the draft's recommendation stands.

Refine the chosen option into the final design, in the same folder:

- `README.md`, rewritten with these headings:
  - `## Chosen design`: the option and the human's note, and what you changed from the option and why. Name the options not chosen in a line each.
  - `## Routes and components`: the routes, screens and components, which exist already (cite `path:line`) and which are new, and the data each shows.
  - `## States`: for each screen or component, its empty, loading and error states, and what the user can do in each.
  - `## Accessibility`: the concrete decisions: keyboard path and focus order, labels and roles, contrast and non-colour cues, motion.
- `wireframe.svg`, `wireframe.html` or `wireframe.md`: the final wireframe, in the same formats as the options (an HTML one has no `<script>`, no event handler attributes and no external requests). It shows the chosen design with the refinements.
- Keep every `option-<n>` file as it is.

Change nothing outside `{{artifact_dir}}/`. The factory checks that `README.md` has the four headings above, that a `wireframe.svg`, `wireframe.html` or `wireframe.md` exists, and that no changed file is outside the folder; a failed check is a failed attempt.

This item ends at an Accept gate, not a pull request: once the check passes and the second opinion is answered, a human reads the design there. Accept keeps the folder as it is in the factory, outside the repository, where later items read it; nothing is committed to the base branch. Revise sends it back to you with a note.
