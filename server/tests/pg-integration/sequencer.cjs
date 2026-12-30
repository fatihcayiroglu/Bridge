// The suites share one database, and only some of them create its tables. Jest starts with what failed or lasted longest
// the time before, so on an empty database the outcome depended on the run before. Now: the one that creates the tables,
// then the others by name.
const Sequencer = require('@jest/test-sequencer').default;

const FIRST = 'account-sessions.pgtest.ts';

module.exports = class extends Sequencer {
  sort(tests) {
    const rank = (test) => (test.path.endsWith(FIRST) ? 0 : 1);
    return [...tests].sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : 1));
  }
};
