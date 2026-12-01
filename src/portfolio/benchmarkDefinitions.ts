/**
 * Compatibility re-export. The immutable benchmark basket definitions now live
 * in `contracts/benchmarkDefinitions.ts` (L0) so market-layer consumers such as
 * `ashare/etf.ts` can read them without importing the portfolio layer.
 */
export * from '../contracts/benchmarkDefinitions.js';
