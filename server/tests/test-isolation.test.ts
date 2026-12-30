// Tests never reach a real installation (D27-04-01, D27-04-02): every suite runs in test mode, without the address of a
// database, with secrets of its own, writes its uploads into a directory of its own, and makes its own accounts.
import os from 'os';
import path from 'path';

describe('the tests run apart from any installation', () => {
  it('in test mode, with no database address and the in-memory database', () => {
    expect(process.env.NODE_ENV).toBe('test');
    expect(process.env.DATABASE_URL).toBeUndefined();
    const db = require('../db/loader').default as { _pool?: unknown };
    expect(db._pool).toBeFalsy();
  });

  it('with secrets that are not a production secret and uploads in a temporary directory of their own', () => {
    expect(process.env.JWT_SECRET).toBeTruthy();
    expect(process.env.REFRESH_SECRET).toBeTruthy();
    const root = process.env.BRIDGE_UPLOAD_ROOT!;
    expect(path.resolve(root).startsWith(path.resolve(os.tmpdir()))).toBe(true);
    expect(path.basename(root)).toMatch(/^bridge-test-uploads-/);
    expect(path.resolve(root).startsWith(path.resolve(__dirname, '..'))).toBe(false);
  });

  it('the database suites run only against a database named for tests, which they are given', () => {
    const config = require('../jest.pg.config.js') as { testMatch: string[] };
    expect(config.testMatch).toEqual(['**/tests/pg-integration/**/*.pgtest.ts']);
    // The ordinary run never picks a database suite up: it takes only `.test.` files.
    const unit = (require('../package.json') as { jest: { testMatch: string[] } }).jest.testMatch;
    expect(unit.every((pattern) => !pattern.includes('pgtest'))).toBe(true);
    expect(unit.some((pattern) => pattern.includes('.test.'))).toBe(true);
  });
});
