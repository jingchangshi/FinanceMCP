/**
 * Schema-only leaf for the user-approved portfolio risk policy.
 *
 * Kept separate from `riskPolicy.ts` so the SQLite bootstrap layer (`db.ts`)
 * can create the table without importing the policy engine (which reads the
 * ledger). `riskPolicy.ts` re-exports this constant for compatibility.
 */
export const PORTFOLIO_RISK_POLICY_DDL = `
CREATE TABLE IF NOT EXISTS portfolio_risk_policy (
  account_id TEXT NOT NULL,
  rule_version TEXT NOT NULL,
  approved_on TEXT NOT NULL,
  approval_source TEXT NOT NULL,
  thresholds_json TEXT NOT NULL,
  per_trade_risk_budget_bps INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (account_id, rule_version)
);
`;
