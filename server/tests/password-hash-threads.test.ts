// server/tests/password-hash-threads.test.ts
// Real threads and real bcrypt: what is claimed is that the event loop stays free.
import bcrypt from 'bcryptjs';
import { PasswordHashBusyError, PasswordThreads, compare, hash } from '../lib/passwordHash';

describe('password hashing threads', () => {
  let threads: PasswordThreads;
  afterEach(() => threads?.close());

  it('gives and accepts the same hashes as before', async () => {
    threads = new PasswordThreads(2);
    const made = await threads.run('hash', ['Paröla-1', 6]) as string;
    expect(await bcrypt.compare('Paröla-1', made)).toBe(true);
    const old = await bcrypt.hash('Paröla-1', 6);
    await expect(threads.run('compare', ['Paröla-1', old])).resolves.toBe(true);
    await expect(threads.run('compare', ['paröla-1', old])).resolves.toBe(false);
    await expect(threads.run('compare', ['x', ''])).resolves.toBe(false);
    expect(await compare('Paröla-1', await hash('Paröla-1', 6))).toBe(true);
  });

  it('leaves the event loop free while passwords are checked', async () => {
    threads = new PasswordThreads(2);
    const stored = await bcrypt.hash('x', 11);
    let longest = 0;
    let last = performance.now();
    const beat = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const started = performance.now();
    const answers = await Promise.all(Array.from({ length: 6 }, () => threads.run('compare', ['x', stored])));
    const took = performance.now() - started;
    clearInterval(beat);
    expect(answers).toEqual(Array(6).fill(true));
    // One after the other on the loop they would hold it for almost all of this time.
    expect(longest).toBeLessThan(took / 2);
  });

  it('answers with the error of a hash that cannot be made, and goes on', async () => {
    threads = new PasswordThreads(1);
    await expect(threads.run('hash', ['x', 'not a salt'])).rejects.toThrow(/salt/i);
    await expect(threads.run('hash', ['x', 4])).resolves.toMatch(/^\$2/);
  });

  it('refuses what nobody would wait for, and fails what a lost thread was doing', async () => {
    threads = new PasswordThreads(1, 1);
    const first = threads.run('hash', ['x', 14]);
    const second = threads.run('hash', ['x', 4]);
    await expect(threads.run('hash', ['x', 4])).rejects.toBeInstanceOf(PasswordHashBusyError);
    const lost = expect(first).rejects.toThrow('password thread ended');
    await threads.close();
    await lost;
    await expect(second).resolves.toMatch(/^\$2/);
  });
});
