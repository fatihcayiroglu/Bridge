// Re-read app.log files of an existing run directory (after the parser fix) and rewrite runs.json.
import fs from 'node:fs'; import path from 'node:path';
const dir = process.argv[2];
const runs = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'));
for (const run of runs) {
  const log = path.join(dir, `${String(run.round).padStart(2, '0')}-${run.name}`, 'app.log');
  const marks = {}, info = {}; let frames = [];
  for (const line of fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []) {
    const [key, value] = line.split(' ', 2);
    if (key === 'frames') frames = value.split(',').map(Number);
    else if (key && /^-?\d+(\.\d+)?$/.test(value ?? '')) marks[key] = Number(value);
    else if (key) info[key] = line.slice(key.length + 1);
  }
  Object.assign(run, { marks, info, frames, complete: Boolean(marks.done && frames.length) });
}
fs.writeFileSync(path.join(dir, 'runs.json'), JSON.stringify(runs, null, 1));
console.log(`complete=${runs.filter(r => r.complete).length}/${runs.length}`);
