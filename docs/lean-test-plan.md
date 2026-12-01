# Lean test plan

Wave-0B replaces the former all-in-one diagnosis acceptance file with a suite
that is fast enough to run on every `--full` gate, still fails loudly, and
states exactly which assertions were dropped and why.

## Test tiers

| Tier | Command | Contents | Typical wall time |
| --- | --- | --- | --- |
| Fast gate | `./scripts/gate.sh --fast` | 15 pinned smoke files (`test/v341-*`, `test/fvo-attribution`, `test/midday-check`, ...) | seconds |
| Normal full suite | `./scripts/gate.sh --full` step 1 | every `test/*.test.mjs` **except** `ashare-research-diagnosis.test.mjs` | minutes |
| Slow diagnosis suite | `./scripts/gate.sh --full` step 2 | `ashare-research-diagnosis.test.mjs` only, under `timeout 240s` | ~69 s |
| CI | `.github/workflows/ci.yml` | same split as `--full` | same |

The slow suite is **not** skipped silently on a full gate: it runs as its own
step under a hard `timeout 240s`. If it times out or fails, `gate.sh` exits
non-zero and prints the log tail. There is no `|| true`, no env-based skip, and
no attempt-branch that turns a timeout into a pass.

## Why the old file could not finish

One `diagnoseWatchlist()` call at the old fixture size (1100 stocks × 140
trading days) took ~63 s. The old file made 20 helper calls plus 2 direct
calls — 22 diagnoses, each on its own fixture — so its floor was over 20
minutes even with perfect caching.

The cost model, visible in `src/ashare/researchDiagnosis.ts`:

- `auditWatchlist` prices every watchlist cohort date.
- `compareControls` then calls `scanMarket` **once per usable cohort date**;
  each scan re-prices and re-scores the entire reference universe and computes
  indicators over its history.
- Cost is therefore `O(cohort dates × universe size × history length)`, not
  `O(one scan)`.

## Lean suite budget

The rewritten file contains **8 tests** and makes **6 `diagnoseWatchlist`
executions** (5 call sites; the noise fixture runs twice) — about 20 before:

| Fixture | Size | Diagnoses | Purpose |
| --- | --- | --- | --- |
| heavy | 1000 stocks × 136 days | 1 (shared report) | controls ran, distinct pools, percentage sweep, concentration, read-only |
| noise A | 1000 stocks × 30 days | 1 | pure noise must not yield a mechanism |
| noise B | 1000 stocks × 30 days (identical) | 1 | determinism |
| short | 60 stocks × 25 days | 1 | cohort-floor refusal |
| long/h10 | 60 stocks × 60 days | 1 | horizon-scaled floor |
| unpriced | 1000 stocks × 25 days, 2 priced + 5 ghost members | 1 (returns before controls) | data-quality block |

Measured on Node v24.16.0, this host:

```text
✔ the declared control family runs, and its status follows the cohort floor (59415ms)
✔ each control selects a different pool, so the family can discriminate (1ms)
✔ no rendered percentage is inflated by a factor of 100 (828ms)
✔ industry concentration is either identified or explicitly refused (0ms)
✔ pure noise with no planted mechanism does not yield a confirmed mechanism (7871ms)
✔ refusals are explicit: too few cohorts, horizon-scaled floor, and unpriced majority (564ms)
✔ the diagnosis is read-only and leaves the cache byte-identical (4ms)
✔ the diagnosis is deterministic for the same database state (0ms)
tests 8 / pass 8 / fail 0 / duration_ms 68918 / WALL 68.96s
```

### Fixture floors (why 136 days, why 1000 stocks)

- `auditWatchlist` computes an excess only when the priced reference universe
  has `>= 1000` rows (`validation.ts:114`). Fewer stocks makes every cohort
  `excess: null` and the heavy report `INSUFFICIENT_DATA` — a pass for the
  wrong reason. 1000 is the exact guard, not a round number.
- `scanMarket` marks a stock eligible only after `SCORE_RULES.min_bars = 130`
  bars. With horizon 5, a cohort date can carry a control only at calendar
  index `>= 129`, and its exit needs index `+ 5` to exist. **136 days is the
  smallest calendar with two such cohort dates**, i.e. the smallest sample on
  which every control can still prove it resolved its own exit date
  (`cohorts >= 2`) rather than sharing one.
- At that size each control has 2 cohorts, below `blockInference`'s floor
  `max(20, horizon × 4) = 20`, so controls report `DATA_INSUFFICIENT`.
  **That is a legal refusal, not a lost assertion.** The suite requires the
  family to run and requires its status to follow the declared floor; it does
  not require a mechanism verdict from a sample that the module itself declares
  too small. Claiming a mechanism there would be the defect.

## Retained assertions

| Assertion | Where |
| --- | --- |
| Control family equals the declared order and every model ran | test 1 |
| Control cohorts are per-cohort (`>= 2`), not one shared exit | test 1 |
| Control status is derived from `max(20, horizon × 4)` | test 1 |
| Every control selects a different pool (distinct excesses) | test 2 |
| Verdict reason excess matches `auditWatchlist.mean_excess_pct` | test 3 |
| No rendered percent `>= 1000` anywhere (reason/claims/markdown) | test 3 |
| Every control excess is `< 100` in absolute value | test 3 |
| Every claim has a known tier, text and dimension | test 3 |
| Markdown carries the verdict and tier labels | test 3 |
| Industry concentration named or explicitly refused; no unqualified alpha claim | test 4 |
| Pure noise does not produce `MECHANISM_IDENTIFIED` or a candidate | test 5 |
| `INSUFFICIENT_DATA` emits no controls and names the real floor | test 6 |
| Floor scales with horizon (`40`, not hardcoded `20`) | test 6 |
| Unpriced majority blocks with `DATA_QUALITY_BLOCKED` | test 6 |
| Diagnosis is read-only on `watchlist` and `daily` | test 7 |
| Same DB state gives identical verdict/claims/controls | test 8 |

## Removed assertions and why

1. **Second percentage fixture / lazy fallback report.** The old file computed
   a percentage report in test 1 and recreated it in test 2 if the first test
   bailed early. Merged into the single shared heavy report; no coverage lost.
2. **Direct "cohort return equals raw-row ratio" SQL test.** It seeded another
   140-day universe and replicated the correct and broken joins in test SQL to
   prove they differ. That is a test of the test's SQL, not of the module: the
   production function's observable output is the control family. The retained
   per-cohort `cohorts >= 2` assertion fails on the original entry-date join
   (all controls return zero cohorts), so the regression is still killed
   without a second heavy diagnosis.
3. **"Exit factor read at exit date" test.** Same duplicate-heavy-fixture
   reason. The behavior it protected is covered by the retained per-cohort
   control assertion above.
4. **Negative-drift `NEGATIVE_EVIDENCE` test.** Required another 140-day
   fixture (~63 s) and its assertions were conditional on the verdict. The
   noise test now asserts unconditionally that non-planted data cannot yield a
   mechanism; the percentage sweep covers signed rendering. Directional
   verdict wording is a product-copy assertion, not a data-integrity one.
5. **Two open caches never share a scan.** The old test guarded a date-keyed
   scan cache that no longer exists in `researchDiagnosis.ts` (grep finds no
   cache). Keeping it would cost two more full diagnoses to test removed code.
6. **"Subsequent diagnosis observes changes on the same connection".** Required
   a 1000-stock fixture and two diagnoses to assert a scan count changes after
   a `stock_basic` delete. The read-only test now verifies the stronger
   invariant (no writes at all), and determinism covers repeatability.
7. **Standalone control-family declaration / Holm monotonicity test.** The
   declared order is asserted in test 1. At 2 cohorts per control every
   `p_value` is `null` by the module's own floor, so the monotonicity loop was
   vacuous on this fixture; asserting it would imply a significance the sample
   cannot support.
8. **Standalone claim-tier test.** Merged into test 3, which already renders
   Markdown; no extra diagnosis.

No assertion was weakened to make the suite pass. The only quantity reduced is
sample size, and every assertion that depends on sample size is explicitly a
refusal assertion.

## Reproduction

From the worktree root, with Node >= 22 and `npm ci` / a built `build/`:

```bash
# slow suite alone (must stay under the 120s budget; hard cap 240s)
/usr/bin/time -f 'WALL=%es' node --test --test-timeout=180000 test/ashare-research-diagnosis.test.mjs

# fast pre-commit gate
./scripts/gate.sh --fast

# full gate: normal suite + slow suite under timeout 240s
./scripts/gate.sh --full

# count diagnosis call sites in the file (5 sites, 6 executions)
grep -c 'diagnoseWatchlist(' test/ashare-research-diagnosis.test.mjs
```
