This item's deliverable is a research document, not code. Write `{{artifact_dir}}/README.md` with these headings, in this order:

- `## Question`: the question the item asks, in your words, and what an answer must settle.
- `## Findings`: what you found. Every claim cites its source: a `path:line` in this repository, a URL, or a command and its output. A claim you cannot source is an unknown, not a finding.
- `## Options and implications`: the options the findings leave open, and what each would change or cost.
- `## Confidence and unknowns`: how sure you are of each finding and why, and what you could not establish.
- `## Recommendation`: what you would do, and which findings it rests on.

Supporting files (data, scripts, longer excerpts) may go in the same folder. Change nothing outside `{{artifact_dir}}/`. The factory checks that `README.md` exists with every heading above and that no changed file is outside the folder; a failed check is a failed attempt.

This item ends at a research gate, not a pull request: once the check passes and the second opinion is answered, a human reads the document there. Accept keeps the folder as it is in the factory, outside the repository, where later items read it; nothing is committed to the base branch. Revise sends it back to you with a note.
