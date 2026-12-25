/** The answer of the routes that verify a sealed log (server/lib/logSeal.ts). */
export interface LogReport {
  intact: boolean;
  sealed: number;
  beforeSeals: number;
  letGo: number;
  headsCompared: number;
  head: { seq: number; seal: string } | null;
  problemCount: number;
}
