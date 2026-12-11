// The Gate actions contract (D-119, architecture.md section 5): pure, so the UI can import it.
import { isCostGate, type Gate, type GateDecision } from './types.ts';

export type Direction = 'forward' | 'back' | 'stop';
export type GateClass = 'merge' | 'review_budget' | 'build_budget' | 'cost' | 'plan';
export interface GateAction { decision: GateDecision; noteRequired: boolean }

/** The row of the Gate actions table a gate takes; undefined for gates outside it (the learn gate, section 5b). */
export function gateClass(g: Gate): GateClass | undefined {
  if (g.kind === 'merge' || g.kind === 'plan') return g.kind;
  if (g.kind !== 'failure') return undefined;
  if (isCostGate(g)) return 'cost';
  if (g.node === 'review') return 'review_budget';
  if (g.node === 'build' || g.node === 'test') return 'build_budget';
}

const act = (decision: GateDecision, noteRequired = false): GateAction => ({ decision, noteRequired });

/** Class → direction → stored decision; a missing direction has no action. */
export const GATE_ACTIONS: Record<GateClass, Partial<Record<Direction, GateAction>>> = {
  merge: { forward: act('approve'), stop: act('reject') }, // back (Request changes) comes with the change template's support for it
  review_budget: { forward: act('override'), back: act('approve'), stop: act('reject') },
  build_budget: { back: act('approve'), stop: act('reject') },
  cost: { forward: act('approve'), stop: act('reject') },
  plan: { forward: act('approve'), back: act('changes', true), stop: act('reject') },
};
