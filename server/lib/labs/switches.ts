// server/lib/labs/switches.ts — operator switches of Bridge Labs: signed, kept with their history, undone by rollback
// (D10-24-07, -08, -09).
//
// Each stored switch carries an HMAC of what it says, made with a key derived from the server secret. A row whose
// signature does not match was not written by this server (or by one with another secret): it is read as SWITCHED
// OFF and reported, since off is the safe side of every feature here. A switch only ever turns a feature off; it
// never turns on anything the catalogue or the operator settings leave off.
import crypto from 'crypto';
import { Labs, type HistoryRow, type SwitchRow } from '../../db/repositories/LabsRepository';
import logger from '../logger';
import { FEATURES } from './catalogue';
import { evaluate, onForEverybody, type Choice, type Env, type State } from './evaluate';

const CACHE_MS = 15_000;
let cached: { at: number; killed: Set<string> } | null = null;

function key(): Buffer {
  const secret = process.env.JWT_SECRET || '';
  return Buffer.from(crypto.hkdfSync('sha256', secret, 'bridge-labs', 'lab-switch-signature-v1', 32));
}

export function signSwitch(row: Pick<SwitchRow, 'id' | 'killed' | 'note' | 'updatedBy' | 'updatedAt'>): string {
  const body = JSON.stringify([row.id, row.killed, row.note, row.updatedBy ?? '', row.updatedAt]);
  return crypto.createHmac('sha256', key()).update(body).digest('base64url');
}

export function signatureHolds(row: SwitchRow): boolean {
  const want = Buffer.from(signSwitch(row));
  const have = Buffer.from(row.signature);
  return want.length === have.length && crypto.timingSafeEqual(want, have);
}

/** The ids switched off now. A row with a broken signature counts as off. Kept for a few seconds. */
export async function killedFeatures(now = Date.now()): Promise<Set<string>> {
  if (cached && now - cached.at < CACHE_MS) return cached.killed;
  try {
    const killed = new Set<string>();
    for (const row of await Labs.switches()) {
      if (!signatureHolds(row)) {
        logger.warn({ event: 'labs.switch.bad_signature', featureId: row.id }, 'A Labs switch with a broken signature is read as off');
        killed.add(row.id);
      } else if (row.killed) killed.add(row.id);
    }
    cached = { at: now, killed };
    return killed;
  } catch (error) {
    // The switches cannot be read: what was read last holds; nothing was ever switched off when nothing was read.
    logger.warn({ event: 'labs.switch.read_failed', err: (error as Error).message }, 'Labs switches could not be read');
    return cached?.killed ?? new Set();
  }
}

export function forgetSwitches(): void { cached = null; }

const operator = (name: string): boolean => process.env[name] === 'true';

export async function labEnv(): Promise<Env> {
  return { killed: await killedFeatures(), operator };
}

export async function statesFor(choice: Choice): Promise<Record<string, State>> {
  return evaluate(choice, await labEnv());
}

/** Server code of a stable feature asks this before doing its work. */
export async function featureOn(id: string): Promise<boolean> {
  return onForEverybody(id, await labEnv());
}

export class LabsError extends Error { constructor(readonly code: string) { super(code); } }

/** Switch a feature off or on again for everybody. Only a killable feature of the catalogue. */
export async function setSwitch(id: string, killed: boolean, note: string, by: string, now = Date.now()): Promise<SwitchRow> {
  const feature = FEATURES.find((f) => f.id === id);
  if (!feature) throw new LabsError('UNKNOWN_FEATURE');
  if (!feature.killable) throw new LabsError('NOT_KILLABLE');
  const base = { id, killed, note: note.slice(0, 500), updatedBy: by, updatedAt: now };
  const row: SwitchRow = { ...base, signature: signSwitch(base) };
  await Labs.set(row);
  forgetSwitches();
  return row;
}

/** Put a switch back as it was before its last change. Nothing changed before: it is on, as the catalogue has it. */
export async function rollbackSwitch(id: string, by: string, now = Date.now()): Promise<SwitchRow> {
  const lines = await Labs.history(id, 2);
  if (!lines.length) throw new LabsError('NOTHING_TO_ROLL_BACK');
  const before: HistoryRow | undefined = lines[1];
  return setSwitch(id, before ? before.killed : false, `rollback${before ? ` to ${new Date(before.changedAt).toISOString()}` : ''}`, by, now);
}
