// server/tests/activity-detach-helper.test.ts
//
// `detachActivitiesForVoiceChannel` davranış sözleşmesi: ses ayrılmasının iki
// taşıyıcısı (P2P `leaveVoice`, SFU `sfu:leave` / oda değişimi) aynı yardımcıyı
// kullanır. Yardımcı fail-safe olmalıdır — aktivite deposu çökse bile ses
// ayrılması ve medya temizliği tamamlanmalıdır.

'use strict';
process.env.NODE_ENV = 'test';

const mockWarn = jest.fn();
jest.mock('../lib/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: (...a: unknown[]) => mockWarn(...(a as [])), error: jest.fn(), debug: jest.fn() },
}));

import { detachActivitiesForVoiceChannel } from '../socket/activityDetach';

beforeEach(() => jest.clearAllMocks());

describe('detachActivitiesForVoiceChannel', () => {
  it('calls the socket hook once with the channel', async () => {
    const hook = jest.fn().mockResolvedValue(undefined);
    await detachActivitiesForVoiceChannel({ leaveActivitiesForChannel: hook }, 'ch-1', 'test');
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith('ch-1');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('is a no-op when the socket has no hook (activities module not composed)', async () => {
    await expect(detachActivitiesForVoiceChannel({}, 'ch-1', 'test')).resolves.toBeUndefined();
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('is a no-op for an empty channel id', async () => {
    const hook = jest.fn().mockResolvedValue(undefined);
    await expect(detachActivitiesForVoiceChannel({ leaveActivitiesForChannel: hook }, '', 'test')).resolves.toBeUndefined();
    expect(hook).not.toHaveBeenCalled();
  });

  it('swallows a hook failure and logs it without the raw error detail leaking to callers', async () => {
    const hook = jest.fn().mockRejectedValue(new Error('activity store down'));
    await expect(detachActivitiesForVoiceChannel({ leaveActivitiesForChannel: hook }, 'ch-2', 'sfu.leave')).resolves.toBeUndefined();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn.mock.calls[0]![0]).toEqual(expect.objectContaining({
      event: 'voice.activity_detach_failed',
      origin: 'sfu.leave',
      channelId: 'ch-2',
    }));
  });
});
