// Found on the Android emulator (android-claude-v2-extended): a DM voice note refused after the recipient
// blocked the sender was described as "...in this channel". A DM refusal needs DM wording.
import { describe, it, expect, afterEach } from 'vitest';
import { render, waitFor, cleanup } from '@testing-library/svelte';
import VoiceRecorderBar from '../js/core/voice/VoiceRecorderBar.svelte';
import { VoiceController } from '../js/core/voice/voice-controller.ts';
import { MemoryVoiceStore, VoiceSendQueue } from '../js/core/voice/voice-queue.ts';
import { VoiceRecorder } from '../js/core/voice/voice-recorder.ts';

afterEach(() => cleanup());

describe('refusal wording', () => {
  it('a refused channel note and a refused DM note are worded differently', async () => {
    const queue = new VoiceSendQueue({ store: new MemoryVoiceStore(), currentUserId: () => 'u', isOnline: () => false, schedule: () => () => {}, send: async () => ({ ok: true }) });
    const controller = new VoiceController({ queue, isSupported: () => true, target: () => null, createRecorder: (o) => new VoiceRecorder({ ...o, env: null }) });
    const { container } = render(VoiceRecorderBar, { controller });
    (controller as unknown as { set(p: object): void }).set({
      pending: [
        { id: 'ch', state: 'failed', durationSec: 3, reason: 'forbidden', channelId: 'c1' },
        { id: 'dm', state: 'failed', durationSec: 3, reason: 'forbidden', channelId: '' },
      ],
    });
    await waitFor(() => expect(container.querySelectorAll('.vm-pending')).toHaveLength(2));
    const channelText = container.querySelector('[data-pending-id="ch"] .vm-pending-text')!.textContent!;
    const dmText = container.querySelector('[data-pending-id="dm"] .vm-pending-text')!.textContent!;
    expect(channelText).not.toBe(dmText);
    expect(dmText.toLowerCase()).not.toMatch(/kanal|channel/);
  });
});
