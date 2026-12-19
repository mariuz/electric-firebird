/**
 * epoch-sql.ts – the SQL expression triggers use for "now, in epoch milliseconds".
 *
 * Firebird reads a zoneless `TIMESTAMP '1970-01-01 00:00:00'` literal in the session time zone, so
 * measuring from it gives a value that is off by the local UTC offset. Firebird 4.0 and later accept
 * a zone in the literal; Firebird 3 has no time zones at all and keeps the zoneless form, whose
 * result is then the server's local wall-clock time.
 */

/** PSQL/DSQL expression for the current time in epoch milliseconds. */
export function epochMsNowSql(utc = true): string {
  return utc
    ? `DATEDIFF(MILLISECOND FROM TIMESTAMP '1970-01-01 00:00:00 UTC' TO CURRENT_TIMESTAMP)`
    : `DATEDIFF(MILLISECOND FROM TIMESTAMP '1970-01-01 00:00:00' TO CURRENT_TIMESTAMP)`;
}

/**
 * True when the engine behind `db` has time zones (Firebird 4.0+), read from
 * `RDB$GET_CONTEXT('SYSTEM', 'ENGINE_VERSION')`. An engine whose version cannot be read is taken
 * to be a current one.
 */
export async function engineHasTimeZones(db: {
  query: (sql: string) => Promise<{ rows: unknown[] }>;
}): Promise<boolean> {
  try {
    const res = await db.query(
      `SELECT RDB$GET_CONTEXT('SYSTEM', 'ENGINE_VERSION') AS V FROM RDB$DATABASE`,
    );
    const row = (res.rows[0] ?? {}) as Record<string, unknown>;
    const major = Number.parseInt(String(row.V ?? row.v ?? ''), 10);
    return Number.isNaN(major) ? true : major >= 4;
  } catch {
    return true;
  }
}
