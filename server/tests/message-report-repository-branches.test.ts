// server/tests/message-report-repository-branches.test.ts
//
// ════════════════════════════════════════════════════════════════════════════
// MESAJ ŞİKÂYETİ DEPOSU — YİNELEME, YARIŞ VE DURUM GEÇİŞLERİ
// ════════════════════════════════════════════════════════════════════════════
//
// Şikâyet kaydı bir MODERASYON kuyruğudur. Ölçülmemiş dallar iki gerçek
// arızayı gizliyordu:
//
//   · YİNELENEN ŞİKÂYET — aynı kullanıcı aynı mesajı iki kez şikâyet ederse
//     kuyruk şişer. Benzersizlik ihlali (23505 ya da sürücüye özgü "duplicate"
//     metni) BAŞARILI yinelenen istek sayılmalıdır; ama başka her hata
//     yutulmamalıdır.
//   · ÇİFT KARAR — iki moderatör aynı anda karar verirse İKİNCİSİ sessizce
//     kazanmamalıdır. Aynı kararı tekrarlamak "already", farklı bir karara
//     çevirmek "conflict"tir.

process.env.NODE_ENV = 'test';

const messageReports = {
  findOne: jest.fn(),
  insert: jest.fn(),
  find: jest.fn(),
  update: jest.fn(),
};

const mockClient = { query: jest.fn(), release: jest.fn() };
const mockPool = { query: jest.fn(), connect: jest.fn(async () => mockClient) };
const mockDb = { messageReports, _pool: undefined as typeof mockPool | undefined,
  _transaction: undefined as typeof withTransaction | undefined };
jest.mock('../db/loader', () => ({ __esModule: true, default: mockDb }));
jest.mock('../db/postgres/pool', () => ({ pool: mockPool }));

import MessageReports from '../db/repositories/MessageReportRepository';
import { withTransaction } from '../db/postgres/transaction';
import { ACCEPT_FENCE_SQL, FenceError } from '../lib/pgFencing';
import { captureReportEvidence, REPORT_EVIDENCE_RETENTION_RESOURCE } from '../lib/reportEvidence';

const SRV = 'srv-1';
const REPORT = 'rep-1';

const input = {
  serverId: SRV, channelId: 'ch-1', messageId: 'm-1', reporterId: 'u-1',
  reason: 'spam' as const, detail: 'çok tekrar',
  evidence: captureReportEvidence({ content: 'rapor edilen', contentFormat: 1, userId: 'u-2', createdAt: 5 }, 10),
};

function chain(rows: Record<string, unknown>[]) {
  const limit = jest.fn(async () => rows);
  const sort = jest.fn(() => ({ limit }));
  return { chainRoot: { sort }, sort, limit };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockDb._pool = undefined;
  mockDb._transaction = undefined;
  messageReports.findOne.mockResolvedValue(null);
  messageReports.insert.mockImplementation(async (row: Record<string, unknown>) => row);
  messageReports.update.mockResolvedValue({ updated: 1 });
});

// ════════════════════════════════════════════════════════════════════════════
describe('create', () => {
  it('yeni şikâyet AÇIK durumda oluşturulur', async () => {
    const result = await MessageReports.create(input);

    expect(result.created).toBe(true);
    expect(result.row).toMatchObject({
      serverId: SRV, messageId: 'm-1', reporterId: 'u-1',
      status: 'open', resolvedAt: null, resolvedBy: null, resolution: null,
    });
    expect(typeof result.row._id).toBe('string');
  });

  it('AÇIK bir şikâyet zaten varsa yenisi yazılmaz', async () => {
    messageReports.findOne.mockResolvedValue({ _id: REPORT, status: 'open' });

    const result = await MessageReports.create(input);

    expect(result).toEqual({ row: { _id: REPORT, status: 'open' }, created: false });
    expect(messageReports.insert).not.toHaveBeenCalled();
  });

  it.each([
    ['PostgreSQL benzersizlik kodu', Object.assign(new Error('duplicate key value'), { code: '23505' })],
    ['sürücüye özgü DUPLICATE metni', new Error('E11000 duplicate key')],
    ['sürücüye özgü UNIQUE metni', new Error('UNIQUE constraint failed')],
  ])('%s YARIŞTA kazananın satırıyla çözülür', async (_label, error) => {
    messageReports.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ _id: 'kazanan', status: 'open' });
    messageReports.insert.mockRejectedValue(error);

    const result = await MessageReports.create(input);

    expect(result).toEqual({ row: { _id: 'kazanan', status: 'open' }, created: false });
  });

  it('benzersizlik ihlali OLMAYAN hata YUTULMAZ', async () => {
    messageReports.insert.mockRejectedValue(Object.assign(new Error('disk full'), { code: '53100' }));

    await expect(MessageReports.create(input)).rejects.toThrow('disk full');
  });

  it('kodsuz/mesajsız hata da yutulmaz', async () => {
    messageReports.insert.mockRejectedValue({});

    await expect(MessageReports.create(input)).rejects.toBeDefined();
  });

  it('benzersizlik ihlali sonrası KAZANAN bulunamazsa hata yayılır', async () => {
    messageReports.findOne.mockResolvedValue(null);
    messageReports.insert.mockRejectedValue(Object.assign(new Error('duplicate'), { code: '23505' }));

    await expect(MessageReports.create(input)).rejects.toThrow('duplicate');
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('findOpenForServer', () => {
  it('yalnız AÇIK kayıtları sunucuya göre, YENİDEN ESKİYE sıralar', async () => {
    const { chainRoot, sort, limit } = chain([{ _id: REPORT }]);
    messageReports.find.mockReturnValue(chainRoot);

    const rows = await MessageReports.findOpenForServer(SRV);

    expect(messageReports.find).toHaveBeenCalledWith({ serverId: SRV, status: 'open' });
    expect(sort).toHaveBeenCalledWith({ createdAt: -1, _id: -1 });
    expect(limit).toHaveBeenCalledWith(200);
    expect(rows).toEqual([{ _id: REPORT }]);
  });

  it.each([
    ['sıfır', 0, 1],
    ['negatif', -5, 1],
    ['üst sınırın üstünde', 5_000, 500],
    ['sınır içinde', 50, 50],
  ])('%s limit güvenli aralığa çekilir', async (_label, requested, expected) => {
    const { chainRoot, limit } = chain([]);
    messageReports.find.mockReturnValue(chainRoot);

    await MessageReports.findOpenForServer(SRV, requested);

    expect(limit).toHaveBeenCalledWith(expected);
  });
});

describe('PostgreSQL report privacy and retention fences', () => {
  const empty = { rows: [], rowCount: 0 };
  const open = { _id: REPORT, status: 'open' };
  const reporter = ['u-1', 'm-1'];
  const selectReport = /SELECT \* FROM message_reports WHERE "reporterId" = \$1 AND "messageId" = \$2 AND status = 'open'/;

  beforeEach(() => {
    mockDb._pool = mockPool;
    mockDb._transaction = withTransaction;
    mockClient.query.mockReset().mockResolvedValue(empty);
  });

  it.each([
    ['active human', 'writer', true, 'writer', 'Stored name'],
    ['erasure wins the lock', 'writer', false, 'deleted-user', ''],
    ['already erased', 'deleted-user', null, 'deleted-user', ''],
    ['non-human author', 'bot:fixture', null, 'bot:fixture', 'Stored name'],
    ['missing author metadata', null, null, null, 'Stored name'],
  ] as const)('locks and preserves only legitimate evidence for %s', async (_case, author, present, storedId, storedName) => {
    mockClient.query.mockResolvedValueOnce(empty);
    if (present !== null) mockClient.query.mockResolvedValueOnce(present ? { rows: [{ _id: author }] } : empty);
    mockClient.query.mockResolvedValueOnce(empty).mockResolvedValueOnce({ rows: [open] });
    const evidence = { ...input.evidence, evidenceAuthorId: author, evidenceAuthorName: 'Stored name' };
    const threadId = present ? 'thread-fixture' : undefined;

    await expect(MessageReports.create({ ...input, threadId, evidence })).resolves.toEqual({ row: open, created: true });
    const calls = mockClient.query.mock.calls;
    expect(calls[0]).toEqual(['BEGIN']);
    if (present !== null) expect(calls[1]).toEqual(['SELECT _id FROM users WHERE _id = $1 FOR SHARE', [author]]);
    const selection = present === null ? 1 : 2;
    expect(calls[selection]).toEqual([expect.stringMatching(selectReport), reporter]);
    expect(calls[selection + 1][0]).toMatch(/^INSERT INTO message_reports .* ON CONFLICT DO NOTHING RETURNING \*$/);
    expect(calls[selection + 1][1]).toEqual([
      expect.any(String), SRV, input.channelId, input.messageId, threadId ?? null, input.reporterId,
      input.reason, input.detail, 'open', expect.any(Number), null, null, null,
      ...Object.values({ ...evidence, evidenceAuthorId: storedId, evidenceAuthorName: storedName }),
    ]);
    expect(calls.slice(selection + 2)).toEqual([['COMMIT']]);
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('does not insert a duplicate when an open row is already present or wins a race (%s)', async existing => {
    mockClient.query.mockResolvedValueOnce(empty).mockResolvedValueOnce({ rows: [{ _id: 'u-2' }] });
    if (existing) mockClient.query.mockResolvedValueOnce({ rows: [open] });
    else mockClient.query.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockResolvedValueOnce({ rows: [open] });
    await expect(MessageReports.create(input)).resolves.toEqual({ row: open, created: false });
    expect(mockClient.query.mock.calls.filter(([query]) => query.startsWith('INSERT'))).toHaveLength(existing ? 0 : 1);
    expect(mockClient.query).toHaveBeenLastCalledWith('COMMIT');
  });

  it('rolls back a conflicting insert without an authoritative winner', async () => {
    mockClient.query.mockResolvedValueOnce(empty).mockResolvedValueOnce({ rows: [{ _id: 'u-2' }] });
    await expect(MessageReports.create(input)).rejects.toThrow('Report insertion conflicted without an open report');
    expect(mockClient.query).toHaveBeenNthCalledWith(5, expect.stringMatching(selectReport), reporter);
    expect(mockClient.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(mockClient.release).toHaveBeenCalledTimes(1);
  });

  it.each([3, null])('an accepted retention fence scrubs closed evidence on its own transaction (%s)', async rowCount => {
    const lease = { resource: REPORT_EVIDENCE_RETENTION_RESOURCE, owner: 'retention-node', token: 5, expiresAt: 500 };
    mockClient.query.mockResolvedValueOnce(empty).mockResolvedValueOnce({ rowCount: 1, rows: [] })
      .mockResolvedValueOnce({ rowCount, rows: [] });
    await expect(MessageReports.scrubEvidenceResolvedBefore(200, 300, lease)).resolves.toBe(rowCount ?? 0);
    expect(mockClient.query).toHaveBeenNthCalledWith(2, ACCEPT_FENCE_SQL,
      [REPORT_EVIDENCE_RETENTION_RESOURCE, 5, 'retention-node', expect.any(Number)]);
    expect(mockClient.query).toHaveBeenNthCalledWith(3,
      expect.stringMatching(/^UPDATE "message_reports" SET .*"evidenceScrubbedAt".* WHERE .*"status".*"resolvedAt".*"evidenceCapturedAt".*"evidenceScrubbedAt"/),
      expect.arrayContaining([['resolved', 'dismissed'], 200, 300]));
    expect(mockClient.query).toHaveBeenLastCalledWith('COMMIT');
    expect(messageReports.update).not.toHaveBeenCalled();
  });

  it('a stale retention worker cannot scrub evidence and can read the durable winner', async () => {
    const lease = { resource: REPORT_EVIDENCE_RETENTION_RESOURCE, owner: 'old-worker', token: 4, expiresAt: 500 };
    await expect(MessageReports.scrubEvidenceResolvedBefore(200, 300, lease)).rejects.toBeInstanceOf(FenceError);
    expect(mockClient.query.mock.calls).toEqual([
      ['BEGIN'], [ACCEPT_FENCE_SQL, [REPORT_EVIDENCE_RETENTION_RESOURCE, 4, 'old-worker', expect.any(Number)]], ['ROLLBACK'],
    ]);
    mockPool.query.mockResolvedValueOnce({ rows: [{ token: '5', owner: 'winner' }] });
    await expect(MessageReports.retentionFence()).resolves.toEqual({ token: 5, owner: 'winner' });
    expect(mockPool.query).toHaveBeenCalledWith('SELECT token, owner FROM job_fences WHERE resource = $1', [REPORT_EVIDENCE_RETENTION_RESOURCE]);
    mockDb._pool = undefined;
    await expect(MessageReports.retentionFence()).resolves.toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('resolveTargetState', () => {
  const resolve = (resolution: 'resolved' | 'dismissed' = 'resolved') =>
    MessageReports.resolveTargetState({ serverId: SRV, id: REPORT, actorId: 'mod-1', resolution });

  it('bulunmayan şikâyet MISSING döner ve yazma yapılmaz', async () => {
    const result = await resolve();

    expect(result).toEqual({ kind: 'missing' });
    expect(messageReports.update).not.toHaveBeenCalled();
  });

  it('AYNI karar tekrarlanırsa ALREADY döner (yeniden yazılmaz)', async () => {
    const row = { _id: REPORT, status: 'resolved', resolution: 'resolved' };
    messageReports.findOne.mockResolvedValue(row);

    expect(await resolve('resolved')).toEqual({ kind: 'already', row });
    expect(messageReports.update).not.toHaveBeenCalled();
  });

  it('KAPALI şikâyet farklı bir karara çevrilemez', async () => {
    const row = { _id: REPORT, status: 'dismissed', resolution: 'dismissed' };
    messageReports.findOne.mockResolvedValue(row);

    expect(await resolve('resolved')).toEqual({ kind: 'conflict', row });
    expect(messageReports.update).not.toHaveBeenCalled();
  });

  it('durumu bozuk satır da AÇIK sayılmaz', async () => {
    const row = { _id: REPORT };
    messageReports.findOne.mockResolvedValue(row);

    expect(await resolve()).toEqual({ kind: 'conflict', row });
  });

  it.each([
    ['resolved', 'resolved'],
    ['dismissed', 'dismissed'],
  ])('%s kararı KOŞULLU güncellemeyle yazılır', async (resolution, status) => {
    const open = { _id: REPORT, status: 'open' };
    const closed = { _id: REPORT, status, resolution };
    messageReports.findOne.mockResolvedValueOnce(open).mockResolvedValue(closed);

    const result = await MessageReports.resolveTargetState({
      serverId: SRV, id: REPORT, actorId: 'mod-1', resolution: resolution as 'resolved' | 'dismissed',
    });

    expect(messageReports.update).toHaveBeenCalledWith(
      { _id: REPORT, serverId: SRV, status: 'open' },
      { $set: expect.objectContaining({ status, resolution, resolvedBy: 'mod-1' }) },
    );
    expect(result).toEqual({ kind: 'updated', row: closed });
  });

  it('YARIŞTA satır kapanmışsa güncelleme tutmaz ve CONFLICT döner', async () => {
    const open = { _id: REPORT, status: 'open' };
    const raced = { _id: REPORT, status: 'resolved', resolution: 'resolved' };
    messageReports.findOne.mockResolvedValueOnce(open).mockResolvedValue(raced);
    messageReports.update.mockResolvedValue({ updated: 0 });

    expect(await resolve('dismissed')).toEqual({ kind: 'conflict', row: raced });
  });

  it('güncelleme sonucu belirsizse de CONFLICT döner', async () => {
    messageReports.findOne.mockResolvedValueOnce({ _id: REPORT, status: 'open' }).mockResolvedValue(null);
    messageReports.update.mockResolvedValue(null);

    expect(await resolve()).toEqual({ kind: 'conflict', row: null });
  });
});
