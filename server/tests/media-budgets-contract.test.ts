// The budgets for active media workloads (D13-11-28, docs/p7-p10-offline/MEDIA-RESOURCE-BUDGETS.md) hold the code and
// the evidence to account: a ceiling is what the code sends, a measured budget is not below what its source shows,
// and every source named is there.
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
interface Budget { id: string; resource: string; budget: number | number[]; status: 'measured' | 'ceiling'; code?: string; evidence: string; measured: string }
const { budgets, owed } = JSON.parse(read('docs/p7-p10-offline/media-budgets.json')) as { budgets: Budget[]; owed: string[] };
const one = (id: string): Budget => budgets.find((b) => b.id === id)!;
/** The anchor of a Markdown heading, as GitHub makes it. */
const anchor = (heading: string): string => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');

describe('media budgets', () => {
  it('names every budget once, with a kind, a source and what was seen', () => {
    expect(new Set(budgets.map((b) => b.id)).size).toBe(budgets.length);
    for (const b of budgets) {
      expect(['measured', 'ceiling']).toContain(b.status);
      expect(b.measured.length).toBeGreaterThan(5);
      if (b.status === 'ceiling') expect(b.code).toBeTruthy();
    }
    expect(owed.length).toBeGreaterThan(0);
  });

  it('every source is there, down to its section', () => {
    for (const b of budgets) {
      const [file, section] = b.evidence.split('#');
      expect(fs.existsSync(path.join(ROOT, file!))).toBe(true);
      if (section) {
        const headings = read(file!).split('\n').filter((l) => /^#{1,6} /.test(l)).map((l) => anchor(l.replace(/^#+ /, '')));
        expect(headings).toContain(section);
      }
    }
  });

  it('the ceilings are those of the code', () => {
    const config = read('server/socket/handlers/mediasoup/config.ts');
    const def = (name: string): number => Number(new RegExp(`const ${name} = envSafeInt\\('[A-Z_]+', ([\\d_]+)`).exec(config)![1]!.replace(/_/g, ''));
    expect(one('audio-send').budget).toBe(def('OPUS_MAX_KBPS'));
    // What is received carries the packet headers too: above the codec's own ceiling, not below it.
    expect(one('audio-receive').budget as number).toBeGreaterThan(def('OPUS_MAX_KBPS'));
    expect(one('camera-send').budget).toBe(def('VIDEO_MAX_KBPS'));
    expect(one('screen-send').budget).toBe(def('SCREEN_MAX_KBPS'));
    const layers = [...config.matchAll(/rid: '[qh]', maxBitrate:\s+([\d_]+)/g)].map((m) => Number(m[1]!.replace(/_/g, '')) / 1000);
    expect(one('camera-layers').budget).toEqual(layers);
    const pictures = read('prototypes/gpui-client/app/src/pictures.rs');
    const [low, high] = one('desktop-picture-cache').budget as number[];
    expect(pictures).toContain(`.clamp(${low} * MIB, ${high} * MIB)`);
    expect(pictures).toContain('return 16 * MIB;');
  });

  it('a measured budget is not below what its source shows', () => {
    const reliability = read('docs/MEDIA_RELIABILITY.md');
    const rows = [...reliability.matchAll(/^\| (\d+) \| [^|]+\| [^|]+\| (\d+) streams, (\d+) kbit\/s[^|]*\| ([\d.]+) % \| ~(\d+) MB \|$/gm)]
      .map((m) => ({ people: Number(m[1]), streams: Number(m[2]), kbps: Number(m[3]), cpu: Number(m[4]), rss: Number(m[5]) }));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const r of rows) {
      expect(r.kbps).toBeLessThanOrEqual(r.streams * (one('audio-receive').budget as number));
      expect(r.cpu).toBeLessThanOrEqual(r.people * (one('sfu-cpu-audio').budget as number));
      expect(r.rss).toBeLessThanOrEqual(one('sfu-ram-audio').budget as number);
    }
    const heap = /client JS heap (\d+) → (\d+) MB/.exec(reliability)!;
    expect(Number(heap[2])).toBeLessThanOrEqual(one('web-heap-soak').budget as number);
    const drift = /owner node RSS\s+([\d,]+) → ([\d,]+) kB/.exec(reliability)!;
    const kb = (s: string) => Number(s.replace(/,/g, ''));
    expect((kb(drift[2]!) - kb(drift[1]!)) / 1024).toBeLessThanOrEqual(one('sfu-soak').budget as number);
    const photos = read('docs/p7-p10-offline/NATIVE-UI-PERFORMANCE-20261224.md');
    const highest = /\*\*Shown size only, two decoded at a time\*\* \| \*\*\d+ MB\*\* \| \*\*\d+ MB\*\* \| \*\*\d+ MB\*\* \| \*\*(\d+) MB\*\*/.exec(photos)!;
    expect(Number(highest[1])).toBeLessThanOrEqual(one('desktop-pictures').budget as number);
  });

  it('the page and the file say the same', () => {
    const page = read('docs/p7-p10-offline/MEDIA-RESOURCE-BUDGETS.md');
    for (const name of ['OPUS_MAX_KBPS', 'VIDEO_MAX_KBPS', 'SCREEN_MAX_KBPS', 'SIMULCAST_ENCODINGS', 'pictures::budget']) expect(page).toContain(name);
    expect(page).toContain('3,000 kbit/s');
    expect(page).toContain('2,500 kbit/s');
    expect(page).toContain('400 MB');
  });
});
