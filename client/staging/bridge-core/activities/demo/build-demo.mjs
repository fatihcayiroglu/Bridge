#!/usr/bin/env node
/** Build a self-contained offline HTML demo from the exact MiniGolfRound TypeScript core.
 * Requires local tsc binary; no npm install or network. Output is NOT a production asset.
 */
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTsc } from '../build-tsc.mjs';
const here=dirname(fileURLToPath(import.meta.url));
const core=resolve(here,'../mini-golf.ts');
const tmp=mkdtempSync(join(tmpdir(),'bridge-mini-golf-'));
try {
  const check=runTsc(['--strict','--skipLibCheck','--target','ES2022','--module','ES2022',
    '--lib','ES2022','--outDir',tmp,core]);
  if(check.status!==0)throw new Error(`TypeScript compilation failed: ${check.error?.message ?? check.stderr}\n${check.stdout}`);
  const emitted=join(tmp,'mini-golf.js');
  if(!existsSync(emitted))throw new Error('Expected emitted mini-golf.js');
  const compiled=readFileSync(emitted,'utf8');
  if(/\bimport\s|\bexport\s*\{/.test(compiled))throw new Error('Unexpected module import/export format');
  const runnable=compiled.replace(/\bexport\s+(?=(?:class|const|function)\b)/g,'');
  if(/\bexport\b/.test(runnable)||!runnable.includes('class MiniGolfRound'))throw new Error('Cannot inline game engine');
  const template=readFileSync(join(here,'mini-golf-demo.html.template'),'utf8');
  const demo=readFileSync(join(here,'mini-golf-demo.js'),'utf8');
  if(!template.includes('/*__BRIDGE_GOLF_CORE__*/')||!template.includes('/*__BRIDGE_GOLF_DEMO__*/'))throw new Error('Missing template slots');
  const html=template.replace('/*__BRIDGE_GOLF_CORE__*/',runnable).replace('/*__BRIDGE_GOLF_DEMO__*/',demo);
  const dest=join(here,'mini-golf-playable.html');
  writeFileSync(dest,html,'utf8');
  process.stdout.write(`Built offline demo: ${dest} (${Buffer.byteLength(html)} bytes)\n`);
} finally {rmSync(tmp,{recursive:true,force:true});}
