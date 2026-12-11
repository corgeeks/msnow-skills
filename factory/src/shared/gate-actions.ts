// The Gate actions contract (D-119, architecture.md section 5): pure, so the UI can import it.
import { isCostGate, type Gate, type GateDecision } from './types.ts';

export type Direction = 'forward' | 'back' | 'stop';
export type GateClass = 'merge' | 'review_budget' | 'build_budget' | 'cost' | 'plan' | 'learn';
export interface GateAction { decision: GateDecision; label: string; noteRequired: boolean }

/** The row of the Gate actions table a gate takes; undefined for gates outside it (unknown kinds). */
export function gateClass(g: Gate): GateClass | undefined {
  if (g.kind === 'merge' || g.kind === 'plan' || g.kind === 'learn') return g.kind;
  if (g.kind !== 'failure') return undefined;
  if (isCostGate(g)) return 'cost';
  if (g.node === 'review') return 'review_budget';
  if (g.node === 'build' || g.node === 'test') return 'build_budget';
}

const act = (decision: GateDecision, label: string, noteRequired = false): GateAction => ({ decision, label, noteRequired });

/** Class → direction → stored decision; a missing direction has no action. */
export const GATE_ACTIONS: Record<GateClass, Partial<Record<Direction, GateAction>>> = {
  merge: { forward: act('approve', 'Merge'), back: act('changes', 'Request changes', true), stop: act('reject', 'Cancel item') },
  review_budget: { forward: act('override', 'Open PR as-is'), back: act('approve', 'Rework'), stop: act('reject', 'Cancel item') },
  build_budget: { back: act('approve', 'Rework'), stop: act('reject', 'Cancel item') },
  cost: { forward: act('approve', 'Keep spending'), stop: act('reject', 'Cancel item') },
  learn: { forward: act('approve', 'Apply proposals'), stop: act('reject', 'Cancel item') },
  plan: { forward: act('approve', 'Create children'), back: act('changes', 'Re-plan', true), stop: act('reject', 'Cancel item') },
};

/** The action a closed gate took, for prompts and the brief; undefined while open or for gates outside the table. */
export function takenAction(g: Gate): GateAction | undefined {
  const c = gateClass(g);
  return c && Object.values(GATE_ACTIONS[c]).find((a) => a.decision === g.decision);
}
