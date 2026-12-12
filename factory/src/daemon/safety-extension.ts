import { appendFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { decide, type Decision, type PolicyContext, type Role } from './policy.ts';

/**
 * D-156: the session safety policy, loaded into every omp session the daemon starts (`runSession` always passes it as `-e`).
 * It runs inside omp, so it takes its role and context from `FACTORY_SAFETY` and reports to the file `log`: a `loaded` line when it
 * is in place (the daemon refuses to prompt a session without one) and a `denied` line for each refused call.
 */
export interface SafetyConfig { role: Role; ctx: Omit<PolicyContext, 'home'>; log: string }

interface ToolCallEvent { toolName: string; input?: Record<string, unknown> }
interface Api { on(event: 'tool_call', handler: (e: ToolCallEvent) => { block: true; reason: string } | undefined): void }

export default function safety(pi: Api): void {
  const { role, ctx, log } = JSON.parse(process.env.FACTORY_SAFETY ?? '') as SafetyConfig; // a throw here stops the extension loading, which the daemon sees
  const full: PolicyContext = { ...ctx, home: homedir() };
  pi.on('tool_call', (e) => {
    const call = { toolName: e.toolName, input: e.input ?? {} };
    let d: Decision;
    try { d = decide(role, call, full); } catch (err) { d = { allow: false, reason: `Refused: the session policy failed on this call (${err instanceof Error ? err.message : String(err)}).` }; }
    if (d.allow) return undefined;
    // The tool and the policy's reason only: raw arguments can hold a token or file contents, and the record is committed with the DB in shared mode.
    appendFileSync(log, JSON.stringify({ type: 'denied', tool: e.toolName, reason: d.reason.slice(0, 300) }) + '\n');
    return { block: true, reason: d.reason };
  });
  appendFileSync(log, JSON.stringify({ type: 'loaded' }) + '\n'); // after the hook is registered: the daemon prompts only a session that has it
}
