import { expectedPostgresMajor } from './pg-integration/expectedPostgresMajor';
it.each([[undefined, 16], ['16', 16], ['18', 18]] as const)('selects the declared PG lane %s, independent of actual version', (value, expected) => {
  expect(expectedPostgresMajor(value)).toBe(expected);
});
it.each(['', '0', '17', 'latest', '18.0'])('refuses ambiguous/unconfigured test lane %j', value => {
  expect(() => expectedPostgresMajor(value)).toThrow('PG_TEST_EXPECTED_MAJOR');
});
