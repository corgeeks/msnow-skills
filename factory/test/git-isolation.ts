// Preloaded by `npm test` (node --import) so no git child process in the suite can reach a global signer, and so a developer's own omp agent dir (APPEND_SYSTEM.md) cannot leak into session text.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSigningOffEnv } from '../src/daemon/git.ts';

Object.assign(process.env, gitSigningOffEnv(), { PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), 'omp-agent-')) });
