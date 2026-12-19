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
  const declaredUnreportedRisk = declaration?.unreported_trade_risk ?? null;
  const implicitNoNewTradesAssumed = Boolean(
    replayDate
    && declaration
    && !declaration.unreported_trade_risk
    && declaredThrough !== null
    && declaredThrough < replayDate,
  );
  const blocksExecution = declaredUnreportedRisk === true || declaredThrough === null;
  return {
    coverage,
    policy: 'implicit_no_new_trades_unless_reported' as const,
    implicit_no_new_trades_assumed: implicitNoNewTradesAssumed,
    blocks_execution: blocksExecution,
    // A later attestation can corroborate the replay now, but did not exist at the earlier cutoff.
    retrospectively_declared_through_replay: Boolean(replayDate && declaredThrough && declaredThrough >= replayDate
      && declaration && !declaration.unreported_trade_risk),
    declaration_as_of_trade_date: declaration?.as_of ?? null,
    reported_events_through: declaredThrough,
    declared_unreported_trade_risk: declaredUnreportedRisk,
    broker_verified: false,
  } as const;
}
