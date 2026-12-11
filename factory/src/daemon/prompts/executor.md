# Work item #{{item_id}}: {{title}}

{{body}}
{{#spec_path}}

Specification: `{{spec_path}}`

{{spec}}
{{/spec_path}}
{{#output}}

## Output

{{output}}
{{/output}}
{{#human_notes}}

## From the human

{{human_notes}}
{{/human_notes}}
{{#failure_output}}

## The last attempt did not pass

```
{{failure_output}}
```
{{/failure_output}}
{{#opinion}}

## A second opinion on your work

A model from another family read your diff. This is what it would tell the human. It has no veto: change what you judge should change, and leave the rest.

{{opinion}}

Your final message goes to the human beside this opinion. Say what you changed, and what you left and why.
{{/opinion}}
{{#review_findings}}

## The latest second opinion

The human has seen the pull request and asked for changes (above). Before that, a model from another family said this about the branch:

{{review_findings}}
{{/review_findings}}
{{#sibling_outputs}}

## Finished sibling outputs

These siblings are merged and their outputs are in this worktree. Read the relevant ones before starting. Decisions recorded there bind this item unless the human's notes say otherwise.

{{sibling_outputs}}
{{/sibling_outputs}}

## Where you are

You are in a git worktree of the repository, on a branch made for this item.{{#interrupted}} An earlier session on it was cut off; whatever it did is in the worktree and in `git log`.{{/interrupted}} The outcome above is yours to reach; how is up to you.

When you stop, the factory commits anything uncommitted, runs `{{test_cmd}}`, asks a model from another family for one opinion on the diff, lets you answer it, and opens a pull request. A human then decides whether to merge, with your diff, that opinion and your final message in front of them. The factory does the pushing and the pull request.
{{#architecture_doc}}
The design and its decisions are recorded in `{{architecture_doc}}`. The human reads it as the truth about the system; its decision log names entries after the item that made them, here `D-{{item_id}}`.
{{/architecture_doc}}
Files you put in `{{artifacts_dir}}` (outside the worktree) are shown to the human at the merge decision. A document later siblings should read (a decision, a survey) is committed instead, in `{{output_dir}}/`.

This item has cost ${{spent}} so far; the human is asked before it passes ${{cap}}.
