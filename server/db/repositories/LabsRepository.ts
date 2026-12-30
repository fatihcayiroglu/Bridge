// server/db/repositories/LabsRepository.ts — operator switches of Bridge Labs and their history (migration 130).
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';
import { withTransaction } from '../postgres/transaction';

export interface SwitchRow { id: string; killed: boolean; note: string; updatedBy: string | null; updatedAt: number; signature: string }
export interface HistoryRow { _id: string; featureId: string; killed: boolean; note: string; changedBy: string | null; changedAt: number; signature: string }

const sw = (r: Record<string, unknown>): SwitchRow => ({
  id: String(r.id), killed: r.killed === true, note: String(r.note ?? ''),
  updatedBy: r.updatedBy == null ? null : String(r.updatedBy), updatedAt: Number(r.updatedAt), signature: String(r.signature),
});
const hist = (r: Record<string, unknown>): HistoryRow => ({
  _id: String(r._id), featureId: String(r.featureId), killed: r.killed === true, note: String(r.note ?? ''),
  changedBy: r.changedBy == null ? null : String(r.changedBy), changedAt: Number(r.changedAt), signature: String(r.signature),
});

export const Labs = {
  async switches(): Promise<SwitchRow[]> {
    const { rows } = await pool.query(`SELECT id, killed, note, "updatedBy", "updatedAt", signature FROM lab_switches ORDER BY id`);
    return rows.map(sw);
  },

  async history(featureId: string | null, limit: number): Promise<HistoryRow[]> {
    const { rows } = featureId
      ? await pool.query(`SELECT * FROM lab_switch_history WHERE "featureId" = $1 ORDER BY "changedAt" DESC, _id DESC LIMIT $2`, [featureId, limit])
      : await pool.query(`SELECT * FROM lab_switch_history ORDER BY "changedAt" DESC, _id DESC LIMIT $1`, [limit]);
    return rows.map(hist);
  },

  /** The switch and one line of history, together or not at all. */
  async set(row: SwitchRow): Promise<void> {
    await withTransaction(async (c) => {
      await c.query(
        `INSERT INTO lab_switches (id, killed, note, "updatedBy", "updatedAt", signature) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET killed = $2, note = $3, "updatedBy" = $4, "updatedAt" = $5, signature = $6`,
        [row.id, row.killed, row.note, row.updatedBy, row.updatedAt, row.signature]);
      await c.query(
        `INSERT INTO lab_switch_history (_id, "featureId", killed, note, "changedBy", "changedAt", signature) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [uuidv4(), row.id, row.killed, row.note, row.updatedBy, row.updatedAt, row.signature]);
    });
  },
};
