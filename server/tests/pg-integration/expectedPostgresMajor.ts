// Test-lane configuration, independent of the actual server response.
// The dedicated P7 lane also independently requires real PG16 before Jest.
export function expectedPostgresMajor(value: string | undefined): 16 | 18 {
  if (value === undefined || value === '16') return 16;
  if (value === '18') return 18;
  throw new Error('PG_TEST_EXPECTED_MAJOR must be explicitly 16 or 18');
}
