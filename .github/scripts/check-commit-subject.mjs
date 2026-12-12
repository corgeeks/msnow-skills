#!/usr/bin/env node
// Checks that a commit subject or pull request title is a Conventional Commit header (https://www.conventionalcommits.org).
// release-please reads these subjects on `main` to decide the next factory version, and ignores any it cannot parse.
//
//   check-commit-subject.mjs <commit-message-file>   the commit-msg hook (prek.toml)
//   PR_TITLE="…" check-commit-subject.mjs --pr-title   the pull request title (.github/workflows/commit-subject.yml)
import { readFileSync } from 'node:fs';

export const TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert', 'factory'];
const HEADER = new RegExp(`^(${TYPES.join('|')})(\\([^()\\s]+\\))?!?: \\S`);
// Subjects Git writes itself, or that never reach `main` as they are.
const EXEMPT = /^(Merge |Revert "|fixup! |squash! |amend! )/;

/** Undefined when `subject` passes, else the reason. */
export function problem(subject) {
  if (EXEMPT.test(subject) || HEADER.test(subject)) return undefined;
  return [
    `not a Conventional Commit subject: ${JSON.stringify(subject)}`,
    '',
    'Write it as  type(scope): description  for example:',
    '  feat(factory): move an item to another project',
    '  fix(factory): retry a merge that failed on a server error',
    '  docs: describe the release steps',
    '',
    `Types: ${TYPES.join(', ')} ("factory" is for the daemon's own commits).`,
    'Add ! before the colon for a breaking change: feat(factory)!: drop the old config key',
    'Only feat and fix with the scope "factory" (or a change under factory/) lead to a release. See README.md, "Release management".',
  ].join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = process.argv[2];
  if (!arg) { console.error('usage: check-commit-subject.mjs <commit-message-file> | --pr-title (reads PR_TITLE)'); process.exit(64); }
  // The first line that is not a comment: Git strips comment lines after this hook runs.
  const subject = arg === '--pr-title'
    ? (process.env.PR_TITLE ?? '').trim()
    : (readFileSync(arg, 'utf8').split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#')) ?? '').trim();
  const why = problem(subject);
  if (why) { console.error(why); process.exit(1); }
}
