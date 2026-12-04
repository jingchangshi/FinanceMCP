/** Research-only gate for hypothetical quantities. Not an active policy, order, or state transition. */
export type V35ShadowTechnicalRegime =
  | 'STABILIZING_REBOUND' | 'FALLING_KNIFE' | 'UPTREND_CONFIRMED' | 'BREAKDOWN_EXIT' | 'NEUTRAL_RANGE';

type ShadowProposal = {
  proposed_quantity: number;
  technical_regime: V35ShadowTechnicalRegime | null;
};

export type V35ShadowGateInput = ShadowProposal & (
  | { side: 'BUY'; sleeve: 'CHASSIS' | 'PIONEER' | 'OTHER' }
  | {
      side: 'SELL';
      /** Accepts separate codes or the `+`-joined form of a merged model leg. */
      reason_codes: readonly string[];
      crash_override: boolean | null;
      l2_locked: boolean | null;
      /** Account-wide model posture, including reductions triggered on another instrument. */
      p0_reduce_applied: boolean | null;
      /** Caller-proven quantity needed for cash/risk, including zero; null means unknown. */
      nondeferrable_quantity: number | null;
      as_of_trade_date: string;
      grace: {
        /** Keep this date fixed for the same proposal episode, even after a same-day rerun. */
        first_trade_date: string;
        /** Verified, complete open-session sequence covering both endpoints and the as-of predecessor, even on grace day one. */
        verified_open_trade_dates: readonly string[];
      } | null;
      previous_stop: {
        frozen_trade_date: string;
        basis_trade_date: string;
        /** Close and prior frozen stop, both in the same verified current raw-price basis. */
        close_milli: number;
        stop_milli: number;
      } | null;
      /** Caller-supplied continuation condition; no candidate histogram formula is chosen here. */
      histogram_condition_met: boolean | null;
    }
);

export type V35ShadowGateReason =
  | 'INVALID_QUANTITY' | 'OUTSIDE_SCOPE' | 'FALLING_KNIFE' | 'BUY_GATE_NOT_TRIGGERED' | 'TECHNICAL_EVIDENCE_MISSING'
  | 'MANDATORY_PROTECTION' | 'RISK_POSTURE_UNKNOWN' | 'DEPENDENCY_UNVERIFIED' | 'NO_DISCRETIONARY_QUANTITY'
  | 'REBOUND_NOT_CONFIRMED' | 'GRACE_UNVERIFIED' | 'GRACE_EXPIRED' | 'PRIOR_STOP_UNVERIFIED'
  | 'PRIOR_STOP_BREACHED' | 'HISTOGRAM_CONDITION_UNMET' | 'REBOUND_GRACE';

export interface V35ShadowGateResult {
  outcome: 'UNCHANGED' | 'BYPASS' | 'DEFER_DISCRETIONARY' | 'BUY_NOOP' | 'INVALID_INPUT';
  reason: V35ShadowGateReason;
  /** Hypothetical quantity left in the proposal; not verified sellable shares or buying power. */
  model_quantity: number | null;
  deferred_quantity: number;
  /** One-based inclusive open-session count; null when not evaluated or not verified. */
  grace_session: number | null;
}

const LOT_SIZE = 100;
const MAX_GRACE_SESSIONS = 5;
const ORDINARY_SELL_CODES = new Set([
  'P3_REGIME_ALIGN_CLEAR_NON_TARGET',
  'P3_REGIME_ALIGN_TRIM_OVERWEIGHT',
  'P3_SECTOR_PIONEER_ROTATION', // Shadow-only label; current engine uses the generic zero-target reason.
]);

function wholeLots(quantity: number): boolean {
  return Number.isSafeInteger(quantity) && quantity >= 0 && quantity % LOT_SIZE === 0;
}

function isDate(value: string): boolean {
  if (!/^[1-9]\d{7}$/.test(value)) return false;
  const iso = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  const date = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(iso);
}

function graceTiming(first: string, asOf: string, dates: readonly string[]) {
  if (!dates.every((date, index) => isDate(date) && (index === 0 || dates[index - 1] < date))) return null;
  const start = dates.indexOf(first);
  const end = dates.indexOf(asOf);
  if (start < 0 || end < start) return null;
  return { session: end - start + 1, previousTradeDate: dates[end - 1] ?? null };
}

export function evaluateV35ShadowGate(input: V35ShadowGateInput): V35ShadowGateResult {
  const quantity = input.proposed_quantity;
  const unchanged = (reason: V35ShadowGateReason, session: number | null = null): V35ShadowGateResult => ({
    outcome: 'UNCHANGED', reason, model_quantity: quantity, deferred_quantity: 0, grace_session: session,
  });
  if (!wholeLots(quantity) || quantity === 0) {
    return { ...unchanged('INVALID_QUANTITY'), outcome: 'INVALID_INPUT', model_quantity: null };
  }
  if (input.side === 'BUY') {
    if (input.sleeve !== 'CHASSIS' && input.sleeve !== 'PIONEER') return unchanged('OUTSIDE_SCOPE');
    if (input.technical_regime === 'FALLING_KNIFE') {
      return { ...unchanged('FALLING_KNIFE'), outcome: 'BUY_NOOP', model_quantity: 0 };
    }
    return unchanged(input.technical_regime === null ? 'TECHNICAL_EVIDENCE_MISSING' : 'BUY_GATE_NOT_TRIGGERED');
  }

  const codes = input.reason_codes.flatMap(code => code.split('+')).map(code => code.trim()).filter(Boolean);
  if (input.crash_override === true || input.l2_locked === true || input.p0_reduce_applied === true
    || codes.some(code => code.startsWith('P0_') || code === 'P1_HARD_STOP_8PCT')) {
    return { ...unchanged('MANDATORY_PROTECTION'), outcome: 'BYPASS' };
  }
  if (!codes.length || !codes.every(code => ORDINARY_SELL_CODES.has(code))) return unchanged('OUTSIDE_SCOPE');
  if (input.crash_override !== false || input.l2_locked !== false || input.p0_reduce_applied !== false) {
    return unchanged('RISK_POSTURE_UNKNOWN');
  }
  const required = input.nondeferrable_quantity;
  if (required === null || !wholeLots(required) || required > quantity) return unchanged('DEPENDENCY_UNVERIFIED');
  if (required === quantity) return unchanged('NO_DISCRETIONARY_QUANTITY');
  if (input.technical_regime === null) return unchanged('TECHNICAL_EVIDENCE_MISSING');
  if (input.technical_regime !== 'STABILIZING_REBOUND') return unchanged('REBOUND_NOT_CONFIRMED');

  const asOf = input.as_of_trade_date;
  const grace = input.grace;
  const timing = grace === null ? null : graceTiming(grace.first_trade_date, asOf, grace.verified_open_trade_dates);
  if (timing === null) return unchanged('GRACE_UNVERIFIED');
  const { session, previousTradeDate } = timing;
  // Conservative shadow bound: after five open sessions never grant another exemption.
  if (session > MAX_GRACE_SESSIONS) return unchanged('GRACE_EXPIRED', session);
  const stop = input.previous_stop;
  if (!stop || previousTradeDate === null || stop.frozen_trade_date !== previousTradeDate || stop.basis_trade_date !== asOf
    || !Number.isSafeInteger(stop.close_milli) || stop.close_milli <= 0
    || !Number.isSafeInteger(stop.stop_milli) || stop.stop_milli <= 0) return unchanged('PRIOR_STOP_UNVERIFIED', session);
  if (stop.close_milli < stop.stop_milli) return unchanged('PRIOR_STOP_BREACHED', session);
  if (input.histogram_condition_met === null) return unchanged('TECHNICAL_EVIDENCE_MISSING', session);
  if (input.histogram_condition_met !== true) return unchanged('HISTOGRAM_CONDITION_UNMET', session);

  return {
    outcome: 'DEFER_DISCRETIONARY', reason: 'REBOUND_GRACE', model_quantity: required,
    deferred_quantity: quantity - required, grace_session: session,
  };
}
