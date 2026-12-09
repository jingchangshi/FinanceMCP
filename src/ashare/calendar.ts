import type { DatabaseSync } from 'node:sqlite';

/**
 * Whether `asOf` (YYYYMMDD) is the last open session of its calendar month.
 *
 * Returns `{ last: false }` when a later open day exists, `{ last: true }` when
 * the calendar covers the rest of the month and has no later open day, and null
 * when it cannot prove either (missing cache/table, no row for `asOf`, or a
 * calendar that stops before month end).
 */
export function lastTradingDayOfMonth(
  db: DatabaseSync | null,
  asOf: string,
): { last: boolean; lastSession?: string } | null {
  if (!db) return null;
  try {
    const self = db.prepare('SELECT is_open FROM trade_cal WHERE cal_date = ?').get(asOf) as { is_open: number } | undefined;
    if (!self) return null;
    const year = Number(asOf.slice(0, 4));
    const month = Number(asOf.slice(4, 6));
    // Last *calendar* day of the month (Feb 28/29, Apr 30, ...), not a literal 31.
    const lastCalendarDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const monthEnd = `${asOf.slice(0, 6)}${String(lastCalendarDay).padStart(2, '0')}`;
    const monthStart = `${asOf.slice(0, 6)}01`;
    if (self.is_open !== 1) {
      const row = db.prepare('SELECT MAX(cal_date) AS d FROM trade_cal WHERE is_open = 1 AND cal_date BETWEEN ? AND ?')
        .get(monthStart, monthEnd) as { d: string | null };
      return { last: false, ...(row?.d ? { lastSession: row.d } : {}) };
    }
    const laterOpen = Number((db.prepare('SELECT COUNT(*) AS n FROM trade_cal WHERE is_open = 1 AND cal_date > ? AND cal_date <= ?')
      .get(asOf, monthEnd) as { n: number }).n);
    if (laterOpen > 0) {
      const row = db.prepare('SELECT MAX(cal_date) AS d FROM trade_cal WHERE is_open = 1 AND cal_date BETWEEN ? AND ?')
        .get(monthStart, monthEnd) as { d: string | null };
      return { last: false, ...(row?.d ? { lastSession: row.d } : {}) };
    }
    // Coverage, not proximity: a later closed day in the same month does not
    // prove the calendar knows about the rest of it. The SSE trade_cal carries
    // every calendar date (is_open 0/1), so a row at the month's last calendar
    // day is the evidence that "no later open day" really means month end.
    const covered = db.prepare('SELECT MAX(cal_date) AS d FROM trade_cal WHERE cal_date <= ?')
      .get(monthEnd) as { d: string | null } | undefined;
    return covered?.d === monthEnd ? { last: true } : null;
  } catch {
    return null;
  }
}
