import type { DatabaseSync } from 'node:sqlite';

/**
 * Read-only table-existence probe shared by the market pipeline and the
 * portfolio ledger. It lives in L1 so neither L2 (ashare) nor L3 (portfolio)
 * needs to reach into the other just to ask sqlite_master a question.
 */
export function tableExists(db: DatabaseSync | null | undefined, name: string): boolean {
  if (!db) return false;
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}
