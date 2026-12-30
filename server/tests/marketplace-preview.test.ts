import { previewOf } from '../lib/marketplace/preview';

const bytes = (content: unknown): string => JSON.stringify({ content });

describe('what a package looks like', () => {
  it('comes out of the signed bytes and leaves out the rest', () => {
    expect(previewOf('theme', bytes({ look: { format: 'bridge-appearance', theme: 'dark', accent: '#2fc4b2', colors: { ground: '#101010' }, fonts: { body: 'x' } } })))
      .toEqual({ look: { theme: 'dark', accent: '#2fc4b2', colors: { ground: '#101010' } } });
    const channels = Array.from({ length: 5 }, (_, i) => ({ name: `k${i}`, type: i ? 'text' : 'voice', topic: 'not needed' }));
    const shown = previewOf('template', bytes({ icon: '🎲', categories: [{ name: 'a', channels }, { name: 'b', channels }, { name: 'c' }] })) as { icon: string; channels: unknown[]; count: number };
    expect([shown.icon, shown.count, shown.channels.length, shown.channels[0]]).toEqual(['🎲', 10, 6, { name: 'k0', type: 'voice' }]);
  });
  it('is nothing where there is nothing to be seen, or it cannot be read', () => {
    for (const one of [previewOf('game', bytes({ gameId: 'x' })), previewOf('plugin', null), previewOf('theme', undefined), previewOf('theme', '{'), previewOf('template', bytes({})), previewOf('template', '{}')]) expect(one).toBeNull();
    expect(previewOf('theme', bytes({}))).toEqual({ look: {} });
  });
});
