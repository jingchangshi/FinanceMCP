import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import {
  S5_DOM_HRP_CONTENT_HASH,
  S5_DOM_HRP_IMPLEMENTATION_SHA256,
  S5_DOM_HRP_RELEASE,
  S5_DOM_HRP_RELEASE_SHA256,
} from '../contracts/s5DomHrpRelease.js';
import { S5_EXECUTION_OVERLAY_THRESHOLDS } from '../contracts/s5ExecutionOverlay.js';
import {
  StrategyAdmissionStore,
  type AdmissionAction,
  type AdmissionScope,
} from '../ashare/strategyAdmission.js';
import { validateStrategyRelease, type StrategyRelease } from '../ashare/strategyRelease.js';

export type S5DefensiveReservoirMode = 'CASH_EQUIVALENT' | 'TREASURY_ETF';
export type S5AdmissionStatus = 'APPROVED_LIVE' | 'SHADOW_ONLY';

export interface S5DomHrpPolicy {
  release: StrategyRelease;
  releaseSha256: string;
  contentHash: string;
  implementationSha256: string;
  strategyId: string;
  version: string;
  market: string;
  environment: string;
  admissionStatus: S5AdmissionStatus;
  canExecuteLive: boolean;
  releaseProductionAdmission: StrategyRelease['production_admission'];
  liveOverride: boolean;
  admissionReason: string;
  admissionDbPath: string;
  latestAdmissionAction: AdmissionAction | null;
  latestAdmissionValidFrom: string | null;
  latestAdmissionValidUntil: string | null;
  evaluatedAsOf: string | null;
  lookbackTradeDays: number;
  minEligibleAssets: number;
  maxSingleAssetWeightBps: number;
  rebalanceL1DeadbandBps: number;
  minLegNotionalCny: number;
  defensiveReservoirMode: S5DefensiveReservoirMode;
  defensiveTreasuryEtf: string;
  defensiveCashProxyEtf: string;
  etfPremiumGuardBps: number;
  etfPremiumHysteresisUnlockBps: number;
  etfPremiumHysteresisConsecutiveCloses: number;
  etfNavMaxLagTradeDays: number;
  buyChaseGuardBps: number;
}

export function defaultS5AdmissionDbPath(): string {
  const explicitS5 = process.env.ASHARE_S5_ADMISSION_DB?.trim();
  if (explicitS5) return explicitS5;
  const explicitShared = process.env.ASHARE_STRATEGY_ADMISSION_DB_PATH?.trim();
  if (explicitShared) return explicitShared;
  const portfolioDb = process.env.ASHARE_PORTFOLIO_DB_PATH?.trim();
  if (portfolioDb) return join(dirname(portfolioDb), 'strategy-admission.sqlite');
  return join(homedir(), '.local', 'share', 'ashare-private', 'strategy-admission.sqlite');
}

function parseIntParam(params: Record<string, string>, key: string): number {
  const raw = params[key]?.trim();
  if (!raw || !/^-?\d+$/.test(raw)) {
    throw new Error(`s5_policy_invalid_param:${key}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw new Error(`s5_policy_invalid_param:${key}`);
  }
  return n;
}

export function loadS5DomHrpPolicy(options: {
  accountId?: string;
  asOf?: string;
  admissionDbPath?: string;
} = {}): S5DomHrpPolicy {
  const verifiedHash = validateStrategyRelease(S5_DOM_HRP_RELEASE);
  if (verifiedHash !== S5_DOM_HRP_CONTENT_HASH) {
    throw new Error(`s5_release_content_hash_mismatch:${verifiedHash}!=${S5_DOM_HRP_CONTENT_HASH}`);
  }
  if (S5_DOM_HRP_RELEASE.strategy.implementation_sha256 !== S5_DOM_HRP_IMPLEMENTATION_SHA256) {
    throw new Error('s5_release_implementation_sha256_mismatch');
  }

  const p = S5_DOM_HRP_RELEASE.parameters;
  const defensiveMode = p.defensive_reservoir_mode as S5DefensiveReservoirMode;
  if (defensiveMode !== 'CASH_EQUIVALENT' && defensiveMode !== 'TREASURY_ETF') {
    throw new Error(`s5_policy_invalid_defensive_mode:${p.defensive_reservoir_mode}`);
  }

  const admissionDbPath = options.admissionDbPath?.trim() || defaultS5AdmissionDbPath();
  const accountId = options.accountId?.trim();
  const asOf = options.asOf?.trim();
  const evaluatedAsOf = asOf && /^\d{8}$/.test(asOf)
    ? `${asOf.slice(0, 4)}-${asOf.slice(4, 6)}-${asOf.slice(6, 8)}T07:00:00.000Z`
    : null;

  let admissionStatus: S5AdmissionStatus = 'SHADOW_ONLY';
  let canExecuteLive = false;
  let admissionReason = 'admission_not_evaluated';
  let latestAction: AdmissionAction | null = null;
  let latestValidFrom: string | null = null;
  let latestValidUntil: string | null = null;

  if (!accountId) {
    admissionReason = 'missing_account_id_fail_closed';
  } else if (!existsSync(admissionDbPath)) {
    admissionReason = 'admission_store_missing_fail_closed';
  } else {
    let store: StrategyAdmissionStore | null = null;
    try {
      store = new StrategyAdmissionStore(admissionDbPath, { readOnly: true });
      const scope: AdmissionScope = {
        account: accountId,
        market: S5_DOM_HRP_RELEASE.applicability.market,
        environment: S5_DOM_HRP_RELEASE.applicability.environment,
      };
      const matching = store.history()
        .filter(ev =>
          ev.strategy_id === S5_DOM_HRP_RELEASE.strategy.id
          && ev.version === S5_DOM_HRP_RELEASE.strategy.version
          && ev.release_hash === S5_DOM_HRP_CONTENT_HASH
          && ev.account === scope.account
          && ev.market === scope.market
          && ev.environment === scope.environment,
        )
        .sort((a, b) => b.seq - a.seq);
      const latest = matching[0];
      if (!latest) {
        admissionReason = 'no_admission_grant_for_scope';
      } else {
        latestAction = latest.action;
        latestValidFrom = latest.valid_from;
        latestValidUntil = latest.valid_until;
        const storeValidNow = store.check(
          S5_DOM_HRP_RELEASE,
          scope,
          S5_DOM_HRP_IMPLEMENTATION_SHA256,
        );
        const validAtAsOf = evaluatedAsOf
          ? (latest.valid_from <= evaluatedAsOf && evaluatedAsOf < latest.valid_until)
          : true;
        if (storeValidNow && validAtAsOf) {
          admissionStatus = 'APPROVED_LIVE';
          canExecuteLive = true;
          admissionReason = `admitted_by_${latest.action}`;
        } else if (latest.action === 'SUSPEND' || latest.action === 'REVOKE') {
          admissionReason = `admission_${latest.action.toLowerCase()}`;
        } else {
          admissionReason = 'admission_outside_validity_window';
        }
      }
    } catch (error) {
      admissionReason = `admission_store_error:${error instanceof Error ? error.message : String(error)}`;
    } finally {
      store?.close();
    }
  }

  return {
    release: S5_DOM_HRP_RELEASE,
    releaseSha256: S5_DOM_HRP_RELEASE_SHA256,
    contentHash: S5_DOM_HRP_CONTENT_HASH,
    implementationSha256: S5_DOM_HRP_IMPLEMENTATION_SHA256,
    strategyId: S5_DOM_HRP_RELEASE.strategy.id,
    version: S5_DOM_HRP_RELEASE.strategy.version,
    market: S5_DOM_HRP_RELEASE.applicability.market,
    environment: S5_DOM_HRP_RELEASE.applicability.environment,
    admissionStatus,
    canExecuteLive,
    releaseProductionAdmission: S5_DOM_HRP_RELEASE.production_admission,
    liveOverride: admissionStatus === 'APPROVED_LIVE' && S5_DOM_HRP_RELEASE.production_admission !== 'APPROVED_FOR_ACCOUNT',
    admissionReason,
    admissionDbPath,
    latestAdmissionAction: latestAction,
    latestAdmissionValidFrom: latestValidFrom,
    latestAdmissionValidUntil: latestValidUntil,
    evaluatedAsOf,
    lookbackTradeDays: parseIntParam(p, 'lookback_trade_days'),
    minEligibleAssets: parseIntParam(p, 'min_eligible_assets'),
    maxSingleAssetWeightBps: parseIntParam(p, 'max_single_asset_weight_bps'),
    rebalanceL1DeadbandBps: parseIntParam(p, 'rebalance_l1_deadband_bps'),
    minLegNotionalCny: parseIntParam(p, 'min_leg_notional_cny'),
    defensiveReservoirMode: defensiveMode,
    defensiveTreasuryEtf: p.defensive_treasury_etf,
    defensiveCashProxyEtf: p.defensive_cash_proxy_etf,
    // Validate signed release fields while applying empirically calibrated execution-overlay overrides
    // (400 bps buy limit / 150 bps hysteresis unlock) without mutating TactiCore's signed bundle.
    etfPremiumGuardBps: (() => {
      parseIntParam(p, 'etf_premium_guard_bps');
      return S5_EXECUTION_OVERLAY_THRESHOLDS.premium_guard_buy_max_bps;
    })(),
    etfPremiumHysteresisUnlockBps: S5_EXECUTION_OVERLAY_THRESHOLDS.premium_hysteresis_unlock_max_bps,
    etfPremiumHysteresisConsecutiveCloses: S5_EXECUTION_OVERLAY_THRESHOLDS.premium_hysteresis_consecutive_closes,
    etfNavMaxLagTradeDays: (() => {
      parseIntParam(p, 'etf_nav_max_lag_trade_days');
      return S5_EXECUTION_OVERLAY_THRESHOLDS.premium_nav_max_lag_trading_days;
    })(),
    buyChaseGuardBps: parseIntParam(p, 'buy_chase_guard_bps'),
  };
}

export function resolveSafeOperator(explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed;
  try {
    const u = userInfo().username?.trim();
    if (u) return u;
  } catch {
    // Alpine/distroless containers without /etc/passwd entry for current UID throw ENOENT.
  }
  return process.env.USER?.trim() || (typeof process.getuid === 'function' ? `uid-${process.getuid()}` : 'operator');
}

export function normalizeAdmissionIso(value?: string): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const ms = Date.parse(value.trim());
  if (!Number.isFinite(ms)) throw new Error('invalid_admission_time');
  return new Date(ms).toISOString();
}

export function recordS5AdmissionAction(input: {
  action: AdmissionAction;
  accountId: string;
  reason: string;
  operator?: string;
  validFrom?: string;
  validUntil?: string;
  admissionDbPath?: string;
}): {
  recorded: AdmissionAction;
  account_id: string;
  strategy_id: string;
  version: string;
  content_hash: string;
  admission_db_path: string;
  policy: S5DomHrpPolicy;
} {
  const reason = input.reason.trim();
  if (reason.length === 0) throw new Error('admission_reason_required');
  if (reason.toUpperCase() === 'UNKNOWN') throw new Error('invalid_admission_input');

  const accountId = input.accountId.trim();
  if (!accountId || accountId.toUpperCase() === 'UNKNOWN') throw new Error('invalid_admission_input');

  if (!['GRANT', 'SUSPEND', 'RESUME', 'REVOKE'].includes(input.action)) {
    throw new Error('invalid_admission_action');
  }

  const validFrom = normalizeAdmissionIso(input.validFrom);
  const validUntil = normalizeAdmissionIso(input.validUntil);
  if (input.action === 'GRANT') {
    if (!validFrom || !validUntil) throw new Error('invalid_admission_time');
    if (validFrom >= validUntil) throw new Error('invalid_admission_window');
    if (validUntil <= new Date().toISOString()) throw new Error('admission_window_expired');
  } else if (validFrom && validUntil && validFrom >= validUntil) {
    throw new Error('invalid_admission_window');
  }

  const operator = resolveSafeOperator(input.operator);
  if (operator.toUpperCase() === 'UNKNOWN') throw new Error('invalid_admission_input');

  const dbPath = input.admissionDbPath?.trim() || defaultS5AdmissionDbPath();
  const dir = dirname(dbPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);

  const isCreate = !existsSync(dbPath);
  if (!isCreate) chmodSync(dbPath, 0o600);

  const scope: AdmissionScope = {
    account: accountId,
    market: S5_DOM_HRP_RELEASE.applicability.market,
    environment: S5_DOM_HRP_RELEASE.applicability.environment,
  };

  const store = new StrategyAdmissionStore(dbPath, { create: isCreate });
  try {
    store.record(input.action, S5_DOM_HRP_RELEASE, scope, {
      reason,
      operator,
      validFrom,
      validUntil,
    });
  } finally {
    store.close();
    chmodSync(dir, 0o700);
    if (existsSync(dbPath)) chmodSync(dbPath, 0o600);
  }

  return {
    recorded: input.action,
    account_id: accountId,
    strategy_id: S5_DOM_HRP_RELEASE.strategy.id,
    version: S5_DOM_HRP_RELEASE.strategy.version,
    content_hash: S5_DOM_HRP_CONTENT_HASH,
    admission_db_path: dbPath,
    policy: loadS5DomHrpPolicy({ accountId, admissionDbPath: dbPath }),
  };
}
