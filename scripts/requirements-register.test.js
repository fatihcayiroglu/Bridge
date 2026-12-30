'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { completionClaim, problems, read, requirements } = require('./requirements-register');

test('every requirement of the directives 9 and 10 has its row', () => {
  assert.deepEqual(problems(), []);
  assert.ok(read().length > 1200);
});

test('a requirement keeps the name of its place, and lists are told apart', () => {
  const text = '\n## 9. X\n\n> TITLE\n> 1. First things\n> Do this.\n> Themes:\n>\n> * Dark.\n> * Light.\n> 1. A numbered one.\n> 2. Second things\n> * Dark.\n\n## 10. Y\n';
  assert.deepEqual(requirements(text, 9).map((one) => [one.id, one.section, one.text]), [
    ['D9-01-01', 'First things', 'Do this.'], ['D9-01-02', 'First things / Themes', 'Dark.'], ['D9-01-03', 'First things / Themes', 'Light.'],
    ['D9-01-04', 'First things / Themes', 'A numbered one.'], ['D9-02-01', 'Second things', 'Dark.'],
  ]);
});

test('progress is said by state, not by an unmeasured percentage (directive 46)', () => {
  for (const claim of ['about 80% complete', '90 % done', 'implemented to 70%', 'ready at 95%', 'ten percent complete']) assert.equal(completionClaim(claim), true, claim);
  for (const fine of ['branch coverage 90% or more', 'packet loss up to 5%', '25 of 37 cells automated', '']) assert.equal(completionClaim(fine), false, fine);
});
