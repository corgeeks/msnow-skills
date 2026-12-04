// Preloaded by `npm test` (node --import) so no git child process in the suite can reach a global signer, and so a developer's own omp profile or agent dir (APPEND_SYSTEM.md) cannot leak into session text.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitSigningOffEnv } from '../src/daemon/git.ts';

Object.assign(process.env, gitSigningOffEnv(), { PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), 'omp-agent-')) });
// A named omp profile or a Claude config dir would select another APPEND_SYSTEM.md than the isolated agent dir.
for (const k of ['OMP_PROFILE', 'PI_PROFILE', 'PI_CONFIG_DIR', 'CLAUDE_CONFIG_DIR']) delete process.env[k];
