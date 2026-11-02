import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { summarize, collect } = require('../scripts/ci-wayland-evidence.cjs') as {
  summarize(appLog: string, westonLog: string): unknown;
  collect(appFile: string, westonFile: string, outputFile: string, exitCode: number): unknown;
};

describe('bounded native Wayland diagnostic evidence', () => {
  it('records the real window lifecycle separately from seat presence', () => {
    expect(summarize([
      'wl_registry#2.global(4, "xdg_wm_base", 3)',
      'xdg_surface#7.get_toplevel(new id xdg_toplevel#8)',
      'xdg_toplevel#8.set_min_size(800, 600)',
      'xdg_surface#7.ack_configure(14)',
    ].join('\n'), 'weston 13.0.0')).toMatchObject({
      compositorVersion: '13.0.0',
      counts: { seatAdvertised: 0, wmBaseAdvertised: 1, getToplevel: 1, sizeRequest: 1, configureAck: 1 },
    });
  });

  it('retains the historical warning without inventing a window or a cause', () => {
    const result = summarize("Gdk: gdk_seat_get_keyboard: assertion 'GDK_IS_SEAT (seat)' failed", '');
    expect(result).toMatchObject({ compositorVersion: null,
      counts: { seatAdvertised: 0, getToplevel: 0, configureAck: 0, missingSeatWarning: 1 } });
    expect(JSON.stringify(result)).toContain('do not prove the cause');
  });

  it('accepts both native protocol object formats and records an advertised seat', () => {
    expect(summarize('wl_registry@2.global(9, "wl_seat", 7)\nxdg_surface@4.ack_configure(3)', '')).toMatchObject({
      counts: { seatAdvertised: 1, configureAck: 1 },
    });
  });

  it('never copies title, URL, token, path or arbitrary compositor text', () => {
    const secret = 'PRIVATE_TOKEN_42';
    const json = JSON.stringify(summarize([
      `xdg_toplevel#8.set_title("${secret}")`,
      `wl_display#1.error(4, "https://user:${secret}@server/private")`,
      `xdg_surface#7.ack_configure(14) ${secret}`,
    ].join('\n'), `weston 13.0.0 /private/${secret}`));
    expect(json).not.toContain(secret);
    expect(json).not.toContain('https:');
    expect(json).not.toContain('/private');
    expect(JSON.parse(json)).toMatchObject({ counts: { displayError: 1, configureAck: 1 } });
  });

  it('bounds retained observations while keeping first and last event order', () => {
    const result = summarize('xdg_surface#7.ack_configure(14)\n'.repeat(10000), '');
    expect(result).toMatchObject({ counts: { configureAck: 10000 }, eventLimit: 80 });
    const { events } = result as { events: { line: number }[] };
    expect(events).toHaveLength(80);
    expect(events[0]?.line).toBe(1);
    expect(events[events.length - 1]?.line).toBe(10000);
    expect(JSON.stringify(result).length).toBeLessThan(6000);
  });

  it('writes missing/truncated input and the actual failure status without promoting it to pass', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-wayland-evidence-'));
    try {
      const appFile = path.join(dir, 'app.log');
      fs.writeFileSync(appFile, 'x'.repeat(2 * 1024 * 1024) + '\nxdg_surface#7.ack_configure(14)\n');
      const outputFile = path.join(dir, 'out', 'evidence.json');
      const evidence = collect(appFile, path.join(dir, 'missing.log'), outputFile, 1);
      expect(evidence).toMatchObject({ originalSmokeExitCode: 1,
        input: { appPresent: true, appTruncated: true, westonPresent: false }, counts: { configureAck: 1 } });
      expect(JSON.parse(fs.readFileSync(outputFile, 'utf8'))).toEqual(evidence);
      expect(() => collect(appFile, '', outputFile, -1)).toThrow('Invalid shell exit code');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
