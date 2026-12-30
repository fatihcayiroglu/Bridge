// A pool for repositories that speak SQL: each statement that a case expects is answered by the first pattern that fits, and one that
// nobody expected fails the test. It proves which statements run, in what order and with what; what PostgreSQL makes of them is
// tested in tests/pg-integration.
type Rows = ReadonlyArray<Record<string, unknown>>;
export type Answer = Rows | ((params: unknown[], sql: string) => Rows | Promise<Rows>);

export class FakeSql {
  readonly said: Array<{ sql: string; params: unknown[] }> = [];
  readonly released: Array<Error | undefined> = [];
  private answers: Array<[RegExp, Answer]> = [];

  on(pattern: RegExp, answer: Answer): this { this.answers.unshift([pattern, answer]); return this; }
  reset(): void { this.said.length = 0; this.released.length = 0; this.answers = [[/^(BEGIN|COMMIT|ROLLBACK)\b/, []], [/pg_advisory_xact_lock/, []]]; }

  query = async (sql: string, params: unknown[] = []): Promise<{ rows: Rows; rowCount: number }> => {
    const text = sql.replace(/\s+/g, ' ').trim();
    this.said.push({ sql: text, params });
    const found = this.answers.find(([pattern]) => pattern.test(text));
    if (!found) throw new Error(`nobody expected: ${text}`);
    const rows = typeof found[1] === 'function' ? await found[1](params, text) : found[1];
    return { rows, rowCount: rows.length };
  };
  connect = async () => ({ query: this.query, release: (broken?: Error) => { this.released.push(broken); } });

  /** The statements that change something, by their first words. */
  changes(): string[] { return this.said.map(({ sql }) => /^(?:WITH gone AS \()?((?:INSERT INTO|UPDATE|DELETE FROM) \w+)/.exec(sql)?.[1]).filter((one): one is string => Boolean(one)); }
  last(pattern: RegExp): { sql: string; params: unknown[] } | undefined { return [...this.said].reverse().find(({ sql }) => pattern.test(sql)); }
  ended(): string | undefined { return this.last(/^(COMMIT|ROLLBACK)/)?.sql; }
}
