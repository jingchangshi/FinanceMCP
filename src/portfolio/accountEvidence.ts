import type { AccountCompleteness } from './ledger.js';

/** Dated user declaration, not broker verification or a guarantee of point-in-time evidence. */
export function describeEventCoverage(declaration: AccountCompleteness | null, replayDate: string | null) {
  const coverage = !replayDate ? 'REPLAY_UNAVAILABLE'
    : !declaration ? 'NOT_DECLARED'
    : declaration.as_of > replayDate ? 'DECLARATION_AFTER_REPLAY_DATE'
    : declaration.unreported_trade_risk ? 'UNREPORTED_TRADE_RISK'
    : !declaration.reported_events_through || declaration.reported_events_through < replayDate
      ? 'NOT_CONFIRMED_THROUGH_REPLAY_DATE'
      : 'CONFIRMED_THROUGH_REPLAY_DATE';
  const declaredThrough = declaration?.reported_events_through ?? null;
  return {
    coverage,
    // A later attestation can corroborate the replay now, but did not exist at the earlier cutoff.
    retrospectively_declared_through_replay: Boolean(replayDate && declaredThrough && declaredThrough >= replayDate
      && declaration && !declaration.unreported_trade_risk),
    declaration_as_of_trade_date: declaration?.as_of ?? null,
    reported_events_through: declaration?.reported_events_through ?? null,
    declared_unreported_trade_risk: declaration?.unreported_trade_risk ?? null,
    broker_verified: false,
  } as const;
}
