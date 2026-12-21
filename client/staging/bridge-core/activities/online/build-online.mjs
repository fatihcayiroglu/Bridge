#!/usr/bin/env node
/** Offline build. Compiles the single source-of-truth MiniGolfRound and extracts
 * the same WebGL renderer already used by Bridge's hot-seat demonstration.
 * The generated artifacts are committed to staging for run-without-tsc demos.
 */
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTsc } from '../build-tsc.mjs';
const here=dirname(fileURLToPath(import.meta.url));
const root=resolve(here,'..');
const generated=join(here,'generated');
const tmp=mkdtempSync(join(tmpdir(),'bridge-online-golf-'));
try {
  const run=runTsc(['--strict','--skipLibCheck','--target','ES2022','--module','ES2022',
    '--lib','ES2022','--outDir',tmp,join(root,'mini-golf.ts')]);
  if(run.status!==0)throw new Error(`TypeScript compiler failed (${run.status}): ${run.error?.message ?? run.stderr}\n${run.stdout}`);
  const socialRun=runTsc(['--strict','--skipLibCheck','--target','ES2022','--module','ES2022','--lib','ES2022','--allowImportingTsExtensions','--rewriteRelativeImportExtensions','--outDir',tmp,join(root,'social-room.ts')]);
  if(socialRun.status!==0)throw new Error(`SocialRoom TypeScript compilation failed: ${socialRun.error?.message ?? socialRun.stderr}\n${socialRun.stdout}`);
  const partyRun=runTsc(['--strict','--skipLibCheck','--target','ES2022','--module','ES2022','--lib','ES2022','--outDir',tmp,join(root,'party-access.ts')]);
  if(partyRun.status!==0)throw new Error(`PartyAccess TypeScript compilation failed: ${partyRun.error?.message ?? partyRun.stderr}\n${partyRun.stdout}`);
  const partyCore=readFileSync(join(tmp,'party-access.js'),'utf8');
  const socialCore=readFileSync(join(tmp,'social-room.js'),'utf8');
  const worldCore=readFileSync(join(tmp,'world-map.js'),'utf8');
  const core=readFileSync(join(tmp,'mini-golf.js'),'utf8');
  const raw=readFileSync(join(root,'demo','mini-golf-demo.js'),'utf8');
  const begin='  /* BRIDGE_RENDERER_START */';
  const end='  /* BRIDGE_RENDERER_END */';
  if(raw.indexOf(begin)<0 || raw.indexOf(end)<raw.indexOf(begin))throw new Error('Renderer source markers missing');
  const renderer=raw.slice(raw.indexOf(begin)+begin.length,raw.indexOf(end));
  if(!renderer.includes('class WebGLCourse') || !renderer.includes('render(snapshot'))throw new Error('Renderer contract changed');
  mkdirSync(generated,{recursive:true});
  writeFileSync(join(generated,'core.mjs'),core);
  writeFileSync(join(generated,'social-room.mjs'),socialCore.replace(/from [\"']\.\/world-map\.js[\"']/g, "from './world-map.mjs'"));
  writeFileSync(join(generated,'world-map.mjs'),worldCore);
  writeFileSync(join(generated,'party-access.mjs'),partyCore);
  writeFileSync(join(generated,'renderer.mjs'),"import { STARTER_COURSE } from './core.mjs';\n"+renderer+"\nexport { WebGLCourse };\n");
  process.stdout.write('Generated MiniGolfRound and shared WebGLCourse modules from source.\n');
} finally {rmSync(tmp,{recursive:true,force:true});}
