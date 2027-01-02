#!/usr/bin/env node
// scripts/generate-api-sdk.mjs — D10-40-03: the TypeScript SDK's description of every operation of Bridge's API,
// made from docs/api/openapi.yaml, the one description the server's routes are checked against (validate:openapi).
//
//   node scripts/generate-api-sdk.mjs           writes bot-sdk/src/api.generated.ts
//   node scripts/generate-api-sdk.mjs --check   fails when that file is not what the description makes
//
// Each operation becomes a name (its operationId in camelCase), its method and path, the names of its query
// parameters and the kind of body it takes, and TypeScript types for its path and query parameters, its JSON body
// and its JSON answer where the description gives them (`unknown` where it does not). bot-sdk/src/api.ts calls them.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.join(root, 'docs/api/openapi.yaml');
const TARGET = path.join(root, 'bot-sdk/src/api.generated.ts');
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (name) => (identifier.test(name) ? name : JSON.stringify(name));

export function camel(text) {
  const words = String(text).split(/[^A-Za-z0-9]+/).filter(Boolean);
  const name = words
    .map((w, i) => (i === 0 ? w[0].toLowerCase() + w.slice(1) : w[0].toUpperCase() + w.slice(1)))
    .join('');
  return /^[0-9]/.test(name) ? `op${name}` : name;
}

function refName(ref) {
  const m = /^#\/components\/(schemas|parameters|responses|requestBodies)\/(.+)$/.exec(ref);
  if (!m) throw new Error(`unsupported $ref ${ref}`);
  return { kind: m[1], name: m[2] };
}

function resolve(doc, value) {
  let seen = 0;
  while (value && value.$ref) {
    const { kind, name } = refName(value.$ref);
    value = doc.components?.[kind]?.[name];
    if (++seen > 20 || !value) throw new Error('unresolvable $ref');
  }
  return value;
}

/** A JSON schema as a TypeScript type. */
export function typeOf(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 12) return 'unknown';
  if (schema.$ref) {
    const { kind, name } = refName(schema.$ref);
    if (kind !== 'schemas') return 'unknown';
    return `Schemas[${JSON.stringify(name)}]`;
  }
  let out;
  if (Array.isArray(schema.enum) && schema.enum.length) {
    out = schema.enum.map((v) => JSON.stringify(v)).join(' | ');
  } else if (schema.oneOf || schema.anyOf) {
    out = (schema.oneOf ?? schema.anyOf).map((s) => typeOf(s, depth + 1)).join(' | ') || 'unknown';
  } else if (schema.allOf) {
    out = schema.allOf.map((s) => typeOf(s, depth + 1)).join(' & ') || 'unknown';
  } else {
    const type = Array.isArray(schema.type) ? schema.type : [schema.type];
    const parts = type.map((t) => {
      switch (t) {
        case 'string': return 'string';
        case 'integer':
        case 'number': return 'number';
        case 'boolean': return 'boolean';
        case 'null': return 'null';
        case 'array': return `Array<${typeOf(schema.items, depth + 1)}>`;
        case 'object':
        case undefined: {
          if (t === undefined && !schema.properties && schema.additionalProperties === undefined) return 'unknown';
          const required = new Set(schema.required ?? []);
          const fields = Object.entries(schema.properties ?? {}).map(
            ([name, s]) => `${key(name)}${required.has(name) ? '' : '?'}: ${typeOf(s, depth + 1)}`,
          );
          const extra = schema.additionalProperties;
          if (extra && extra !== false) fields.push(`[key: string]: ${extra === true ? 'unknown' : `${typeOf(extra, depth + 1)} | undefined`}`);
          else if (!schema.properties) fields.push('[key: string]: unknown');
          return `{ ${fields.join('; ')} }`;
        }
        default: return 'unknown';
      }
    });
    out = parts.join(' | ');
  }
  return schema.nullable ? `${out} | null` : out;
}

function bodyKind(op) {
  const content = op.requestBody?.content ?? {};
  if (content['application/json']) return 'json';
  if (content['multipart/form-data']) return 'multipart';
  if (content['application/x-www-form-urlencoded']) return 'form';
  if (Object.keys(content).length) return 'binary';
  return null;
}

function answerOf(doc, op) {
  for (const status of ['200', '201', '202', 200, 201, 202]) {
    const r = op.responses?.[status];
    if (!r) continue;
    const schema = resolve(doc, r)?.content?.['application/json']?.schema;
    return schema ? typeOf(schema) : 'unknown';
  }
  return op.responses?.['204'] || op.responses?.[204] ? 'void' : 'unknown';
}

export function generate(source) {
  const doc = yaml.load(source);
  const schemaLines = Object.entries(doc.components?.schemas ?? {}).map(
    ([name, s]) => `  ${key(name)}: ${typeOf(s)};`,
  );
  const ops = [];
  const names = new Set();
  for (const [route, item] of Object.entries(doc.paths ?? {})) {
    const shared = item.parameters ?? [];
    for (const method of METHODS) {
      const op = item[method];
      if (!op) continue;
      let name = camel(op.operationId ?? `${method} ${route.replace(/[{}]/g, '')}`);
      while (names.has(name)) name += 'Op';
      names.add(name);
      const params = [...shared, ...(op.parameters ?? [])].map((p) => resolve(doc, p)).filter(Boolean);
      const pathParams = params.filter((p) => p.in === 'path');
      const query = params.filter((p) => p.in === 'query');
      const inPath = [...route.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
      const pathType = inPath.length
        ? `{ ${inPath.map((n) => `${key(n)}: string | number`).join('; ')} }`
        : 'Record<string, never>';
      const queryType = query.length
        ? `{ ${query.map((q) => `${key(q.name)}${q.required ? '' : '?'}: ${typeOf(q.schema)}`).join('; ')} }`
        : 'Record<string, never>';
      const kind = bodyKind(op);
      const bodySchema = op.requestBody && resolve(doc, op.requestBody)?.content?.['application/json']?.schema;
      // A change the description gives no body for may still take one (the description is not complete): unknown.
      const undescribed = method === 'get' || method === 'delete' ? 'never' : 'unknown';
      const bodyType = kind === 'json' ? typeOf(bodySchema) : kind === 'multipart' || kind === 'form' ? 'FormData' : kind ? 'Blob | ArrayBuffer | Uint8Array' : undescribed;
      ops.push({
        name,
        method: method.toUpperCase(),
        route,
        summary: String(op.summary ?? '').replace(/\*\//g, '*\\/').split('\n')[0],
        inPath,
        query: query.map((q) => q.name),
        kind,
        bodyRequired: Boolean(op.requestBody?.required),
        pathType,
        queryType,
        bodyType,
        answer: answerOf(doc, op),
        pathParamsDeclared: pathParams.length,
      });
    }
  }
  ops.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines = [
    '// bot-sdk/src/api.generated.ts — made by scripts/generate-api-sdk.mjs from docs/api/openapi.yaml. Do not edit:',
    '// change the description and run `node scripts/generate-api-sdk.mjs` (npm run generate:openapi-runtime does too).',
    '/* eslint-disable */',
    '',
    `/** The API version this was made from. */`,
    `export const API_VERSION = ${JSON.stringify(String(doc.info?.version ?? ''))};`,
    '',
    '/** The shared shapes of the description (components/schemas). */',
    'export interface Schemas {',
    ...schemaLines,
    '}',
    '',
    '/** How an operation takes its body: JSON, a form, or bytes; null when it takes none. */',
    "export type BodyKind = 'json' | 'multipart' | 'form' | 'binary' | null;",
    '',
    'export interface OperationSpec {',
    "  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';",
    '  readonly path: string;',
    '  readonly query: readonly string[];',
    '  readonly body: BodyKind;',
    '}',
    '',
    '/** Every operation of the API, by name. */',
    'export const OPERATIONS = {',
    ...ops.map((o) => `  ${key(o.name)}: { method: '${o.method}', path: ${JSON.stringify(o.route)}, query: ${JSON.stringify(o.query)}, body: ${o.kind ? `'${o.kind}'` : 'null'} },`),
    '} as const satisfies Record<string, OperationSpec>;',
    '',
    'export type OperationName = keyof typeof OPERATIONS;',
    '',
    '/** What each operation takes and answers. */',
    'export interface Operations {',
    ...ops.flatMap((o) => [
      ...(o.summary ? [`  /** ${o.method} ${o.route}: ${o.summary.replace(/\s+/g, ' ').trim()} */`] : [`  /** ${o.method} ${o.route} */`]),
      `  ${key(o.name)}: { params: ${o.pathType}; query: ${o.queryType}; body: ${o.bodyType}; bodyRequired: ${o.bodyRequired}; response: ${o.answer} };`,
    ]),
    '}',
    '',
  ];
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const made = generate(readFileSync(SOURCE, 'utf8'));
  if (process.argv.includes('--check')) {
    let now = '';
    try { now = readFileSync(TARGET, 'utf8'); } catch { /* missing */ }
    if (now !== made) {
      console.error('bot-sdk/src/api.generated.ts is not what docs/api/openapi.yaml makes: run node scripts/generate-api-sdk.mjs');
      process.exit(1);
    }
    console.log('api.generated.ts is current');
  } else {
    writeFileSync(TARGET, made);
    const count = (made.match(/^ {2}\S+: \{ method:/gm) ?? []).length;
    console.log(`bot-sdk/src/api.generated.ts: ${count} operations`);
  }
}
