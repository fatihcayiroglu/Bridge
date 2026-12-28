// server/db/repositories/PersonalNoteRepository.ts — a person's own notes (migration 131; D10-11-02, D10-12-01, D10-12-03).
//
// Only their owner reads or writes them: every query names the owner. A change names the version it was made from, as
// with the pages of a channel, so that two devices of one person do not write over each other unseen.
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../postgres/pool';
import { withTransaction } from '../postgres/transaction';
import { likePattern } from '../../lib/pageLinks';
import type { Written } from './ChannelPageRepository';

export const NOTES_MAX = 2000;
export const NOTE_VERSIONS_KEPT = 20;

export interface NoteHead { id: string; title: string; tags: string[]; version: number; updatedAt: number }
export interface Note extends NoteHead { body: string; links: string[]; createdAt: number }

type Row = Record<string, unknown>;
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
const headOf = (r: Row): NoteHead => ({ id: String(r._id), title: String(r.title), tags: list(r.tags), version: Number(r.version), updatedAt: Number(r.updatedAt) });
const noteOf = (r: Row): Note => ({ ...headOf(r), body: String(r.body), links: list(r.links), createdAt: Number(r.createdAt) });
const isTaken = (err: unknown): boolean => (err as { code?: string }).code === '23505';
const LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 131))';

class PersonalNoteRepository {
  /** The newest first; with `q` and `tag` only those that hold the words and carry the tag. */
  async list(ownerId: string, q: string | null = null, tag: string | null = null, limit = 500): Promise<Array<NoteHead & { snippet: string }>> {
    const { rows } = await pool.query(
      `SELECT _id, title, tags, version, "updatedAt",
              substr(body, greatest(1, CASE WHEN $5::text IS NULL THEN 1 ELSE strpos(lower(body), lower($5)) - 60 END), 160) AS snippet
       FROM personal_notes WHERE "ownerId" = $1 AND ($2::text IS NULL OR title ILIKE $2 OR body ILIKE $2) AND ($3::text IS NULL OR tags ? $3)
       ORDER BY "updatedAt" DESC, _id LIMIT $4`, [ownerId, q ? likePattern(q) : null, tag, limit, q || null]);
    return rows.map((r) => ({ ...headOf(r), snippet: String(r.snippet ?? '') }));
  }

  async find(ownerId: string, id: string): Promise<Note | null> {
    const { rows } = await pool.query('SELECT * FROM personal_notes WHERE _id = $1 AND "ownerId" = $2', [id, ownerId]);
    return rows[0] ? noteOf(rows[0]) : null;
  }

  async create(ownerId: string, note: { title: string; body: string; tags: string[]; links: string[] }): Promise<Written<Note>> {
    const now = Date.now();
    try {
      return await withTransaction(async (c) => {
        await c.query(LOCK, [ownerId]);
        const { rows: [count] } = await c.query('SELECT count(*)::int AS n FROM personal_notes WHERE "ownerId" = $1', [ownerId]);
        if (count.n >= NOTES_MAX) return { ok: false, why: 'full' };
        const { rows } = await c.query(
          `INSERT INTO personal_notes (_id, "ownerId", title, body, tags, links, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $7) RETURNING *`,
          [uuidv4(), ownerId, note.title, note.body, JSON.stringify(note.tags), JSON.stringify(note.links), now]);
        return { ok: true, value: noteOf(rows[0]) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'title_taken' };
      throw err;
    }
  }

  async change(ownerId: string, id: string, from: number, note: { title: string; body: string; tags?: string[]; links: string[] }): Promise<Written<Note>> {
    try {
      return await withTransaction(async (c) => {
        const { rows: [now] } = await c.query('SELECT * FROM personal_notes WHERE _id = $1 AND "ownerId" = $2 FOR UPDATE', [id, ownerId]);
        if (!now) return { ok: false, why: 'not_found' };
        const before = noteOf(now);
        if (before.version !== from) return { ok: false, why: 'changed', value: before };
        const tags = note.tags ?? before.tags;
        if (before.title === note.title && before.body === note.body && JSON.stringify(before.tags) === JSON.stringify(tags)) return { ok: true, value: before };
        await c.query('INSERT INTO personal_note_versions ("noteId", version, title, body, "savedAt") VALUES ($1, $2, $3, $4, $5)',
          [id, before.version, before.title, before.body, before.updatedAt]);
        await c.query('DELETE FROM personal_note_versions WHERE "noteId" = $1 AND version <= $2', [id, before.version - NOTE_VERSIONS_KEPT]);
        const { rows } = await c.query(
          `UPDATE personal_notes SET title = $2, body = $3, tags = $4::jsonb, links = $5::jsonb, "updatedAt" = $6, version = version + 1
           WHERE _id = $1 RETURNING *`, [id, note.title, note.body, JSON.stringify(tags), JSON.stringify(note.links), Date.now()]);
        return { ok: true, value: noteOf(rows[0]) };
      });
    } catch (err) {
      if (isTaken(err)) return { ok: false, why: 'title_taken' };
      throw err;
    }
  }

  async remove(ownerId: string, id: string): Promise<boolean> {
    return ((await pool.query('DELETE FROM personal_notes WHERE _id = $1 AND "ownerId" = $2', [id, ownerId])).rowCount ?? 0) > 0;
  }

  async versions(ownerId: string, id: string): Promise<Array<{ version: number; title: string; savedAt: number }>> {
    const { rows } = await pool.query(
      `SELECT v.version, v.title, v."savedAt" FROM personal_note_versions v JOIN personal_notes n ON n._id = v."noteId"
       WHERE n._id = $1 AND n."ownerId" = $2 ORDER BY v.version DESC`, [id, ownerId]);
    return rows.map((r) => ({ version: Number(r.version), title: String(r.title), savedAt: Number(r.savedAt) }));
  }

  async version(ownerId: string, id: string, version: number): Promise<{ title: string; body: string } | null> {
    const { rows } = await pool.query(
      `SELECT v.title, v.body FROM personal_note_versions v JOIN personal_notes n ON n._id = v."noteId"
       WHERE n._id = $1 AND n."ownerId" = $2 AND v.version = $3`, [id, ownerId, version]);
    return rows[0] ? { title: String(rows[0].title), body: String(rows[0].body) } : null;
  }

  async backlinks(ownerId: string, title: string): Promise<NoteHead[]> {
    const { rows } = await pool.query(
      'SELECT _id, title, tags, version, "updatedAt" FROM personal_notes WHERE "ownerId" = $1 AND links ? $2 ORDER BY lower(title), _id',
      [ownerId, title.toLowerCase()]);
    return rows.map(headOf);
  }

  async linkMap(ownerId: string): Promise<Array<{ id: string; title: string; tags: string[]; links: string[] }>> {
    const { rows } = await pool.query('SELECT _id, title, tags, links FROM personal_notes WHERE "ownerId" = $1 ORDER BY lower(title), _id', [ownerId]);
    return rows.map((r) => ({ id: String(r._id), title: String(r.title), tags: list(r.tags), links: list(r.links) }));
  }

  /** For the export of one's own data: every note with its text. */
  async allOf(ownerId: string): Promise<Note[]> {
    const { rows } = await pool.query('SELECT * FROM personal_notes WHERE "ownerId" = $1 ORDER BY "createdAt", _id', [ownerId]);
    return rows.map(noteOf);
  }
}

export const PersonalNotes = new PersonalNoteRepository();
