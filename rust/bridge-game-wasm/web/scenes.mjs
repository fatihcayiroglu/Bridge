/**
 * The scene builders of bridge-game-core (Rust, WebAssembly) with the shape of `SCENES` in
 * activities/games/index.ts, so ArcadeRenderer can draw either.
 *
 * A page needs `'wasm-unsafe-eval'` in its script-src to compile a module. Bridge's pages
 * do not allow that today; see docs/p7-p10-offline/GPUI-ROADMAP-AUDIT-20261222.md.
 */
const GAMES = ['mini-golf', 'eight-ball-pool', 'tower-chaos', 'mini-kart-racing', 'parkour-party',
  'mini-football', 'hide-and-seek', 'dodgeball-arena', 'escape-room', 'last-one-standing'];

/** @param {BufferSource} bytes the compiled bridge_game_wasm.wasm */
export async function loadScenes(bytes) {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const core = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const build = (game, view) => {
    const input = encoder.encode(JSON.stringify({ game, view }));
    const at = core.input(input.length);
    if (at === 0) throw new RangeError('view too large');
    // Memory may have grown, which detaches earlier buffers: look at it afresh each time.
    new Uint8Array(core.memory.buffer, at, input.length).set(input);
    if (core.scene() !== 1) throw new TypeError(`not a view of ${game}`);
    return JSON.parse(decoder.decode(new Uint8Array(core.memory.buffer, core.output(), core.output_len())));
  };
  return Object.freeze(Object.fromEntries(GAMES.map(game => [game, view => build(game, view)])));
}
