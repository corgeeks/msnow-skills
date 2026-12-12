This session drafts the options of an architecture decision record (ADR); it does not decide, and it writes no code. Write `{{artifact_dir}}/README.md`:

- A title, then the line `Status: Proposed`.
- `## Context`: what must be decided, why now, and the constraints. Each claim cites its source: a `path:line` in this repository, a URL, or a command and its output.
- `## Options`: at least two options, each under its own `### Option N: <name>` heading (N counting from 1), with its pros, its cons and the evidence for both.
- `## Recommendation`: the option you would choose, and the evidence it rests on.

Change nothing outside `{{artifact_dir}}/`. When you stop, the factory commits the draft and checks that `README.md` exists with at least two `### Option N: <name>` headings; if not, the attempt fails. A human then reads the draft and picks an option. Only after that does the work described below (the test, the second opinion and the pull request) begin, in a later session that writes the decision into this record.
