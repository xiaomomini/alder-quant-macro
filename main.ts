// Entrypoint for predicted-crypto-race-01 (program/v1), Node 22+ type stripping.
// Validates PREDICTED.json in MAKEFUN_BOT_DIR and copies its exact bytes into
// MAKEFUN_OUTPUT_DIR. No network, no secrets, deterministic on repeated runs.

import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LIMIT = 16384;
const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');
const target = join(outDir, 'PREDICTED.json');
function abort(reason: string): never {
  console.error(reason);
  process.exit(1);
}

let meta;
try {
  meta = lstatSync(source);
} catch {
  abort(`missing PREDICTED.json at ${source}`);
}
if (!meta.isFile()) abort(`PREDICTED.json is not a regular file: ${source}`);
if (meta.size > LIMIT) abort(`PREDICTED.json exceeds ${LIMIT} bytes: ${meta.size}`);

const bytes = readFileSync(source);
let text: string;
try {
  text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
} catch {
  abort('PREDICTED.json is not valid UTF-8');
}

let parsed: unknown;
try {
  parsed = JSON.parse(text);
} catch {
  abort('PREDICTED.json is not valid JSON');
}
if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
  abort('PREDICTED.json must be a JSON object');
}

const root = parsed as Record<string, unknown>;
const receipt = root.receipt;
if (typeof root.handle !== 'string') abort('PREDICTED.json handle must be a string');
if (root.order === null || typeof root.order !== 'object' || Array.isArray(root.order)) {
  abort('PREDICTED.json order must be an object');
}
if (
  receipt === null || typeof receipt !== 'object' || Array.isArray(receipt) ||
  typeof (receipt as Record<string, unknown>).signature !== 'string'
) {
  abort('PREDICTED.json receipt.signature must be a string');
}

mkdirSync(outDir, { recursive: true });
writeFileSync(target, bytes);
console.log(`wrote ${target} (${bytes.length} bytes)`);
