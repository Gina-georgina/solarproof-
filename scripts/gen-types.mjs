#!/usr/bin/env node
/**
 * scripts/gen-types.mjs
 *
 * Reads all JSON ABI files from packages/stellar/src/abis/, validates their
 * version metadata against the workspace Cargo.toml version, and generates
 * TypeScript types (function argument/return types and struct/enum types)
 * into packages/stellar/src/abis/generated.ts.
 *
 * The script is idempotent: running it twice produces byte-identical output.
 * It exits non-zero on malformed ABI input so CI fails loudly.
 */

import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const ABIS_DIR = path.join(ROOT, 'packages', 'stellar', 'src', 'abis');
const OUTPUT_FILE = path.join(ABIS_DIR, 'generated.ts');
const CARGO_TOML = path.join(ROOT, 'Cargo.toml');

const SCALAR_TYPE_MAP = {
  u32: 'number',
  i32: 'number',
  u64: 'bigint',
  i64: 'bigint',
  u128: 'bigint',
  i128: 'bigint',
  u256: 'bigint',
  i256: 'bigint',
  bool: 'boolean',
  string: 'string',
  symbol: 'string',
  bytes: 'Uint8Array',
  address: 'string',
  void: 'void',
  '()': 'void',
};

class AbiError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AbiError';
  }
}

function fail(message) {
  throw new AbiError(message);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toPascalCase(name) {
  return String(name)
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function toCamelCase(name) {
  const pascal = toPascalCase(name);
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

function isValidIdentifier(name) {
  return typeof name === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

function safePropertyKey(name) {
  return isValidIdentifier(name) ? name : JSON.stringify(name);
}

async function readCargoVersion() {
  if (!existsSync(CARGO_TOML)) {
    fail(`Cargo.toml not found at ${CARGO_TOML}`);
  }
  const content = await readFile(CARGO_TOML, 'utf8');
  // Match the first `version = "..."` inside the [package] section.
  const packageSection = content.match(/\[package\][\s\S]*?(?=\n\[|$)/);
  if (!packageSection) {
    fail('Could not locate [package] section in Cargo.toml');
  }
  const versionMatch = packageSection[0].match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!versionMatch) {
    fail('Could not locate package version in Cargo.toml');
  }
  return versionMatch[1];
}

function validateAbi(abi, fileName) {
  if (!isPlainObject(abi)) {
    fail(`${fileName}: ABI root must be a JSON object`);
  }

  if (typeof abi.version !== 'string' || abi.version.trim() === '') {
    fail(`${fileName}: missing or invalid "version" metadata`);
  }

  if (typeof abi.name !== 'string' || abi.name.trim() === '') {
    fail(`${fileName}: missing or invalid "name" metadata`);
  }

  if (abi.functions !== undefined && !Array.isArray(abi.functions)) {
    fail(`${fileName}: "functions" must be an array`);
  }

  if (abi.structs !== undefined && !Array.isArray(abi.structs)) {
    fail(`${fileName}: "structs" must be an array`);
  }

  if (abi.enums !== undefined && !Array.isArray(abi.enums)) {
    fail(`${fileName}: "enums" must be an array`);
  }

  for (const fn of abi.functions ?? []) {
    if (!isPlainObject(fn)) {
      fail(`${fileName}: each function entry must be an object`);
    }
    if (typeof fn.name !== 'string' || fn.name.trim() === '') {
      fail(`${fileName}: function entry missing "name"`);
    }
    if (fn.inputs !== undefined && !Array.isArray(fn.inputs)) {
      fail(`${fileName}: function "${fn.name}" has non-array "inputs"`);
    }
    for (const input of fn.inputs ?? []) {
      if (!isPlainObject(input) || typeof input.name !== 'string' || typeof input.type !== 'string') {
        fail(`${fileName}: function "${fn.name}" has malformed input entry`);
      }
    }
    if (fn.outputs !== undefined && !Array.isArray(fn.outputs)) {
      fail(`${fileName}: function "${fn.name}" has non-array "outputs"`);
    }
    for (const output of fn.outputs ?? []) {
      if (!isPlainObject(output) || typeof output.type !== 'string') {
        fail(`${fileName}: function "${fn.name}" has malformed output entry`);
      }
    }
  }

  for (const struct of abi.structs ?? []) {
    if (!isPlainObject(struct)) {
      fail(`${fileName}: each struct entry must be an object`);
    }
    if (typeof struct.name !== 'string' || struct.name.trim() === '') {
      fail(`${fileName}: struct entry missing "name"`);
    }
    if (!Array.isArray(struct.fields)) {
      fail(`${fileName}: struct "${struct.name}" missing "fields" array`);
    }
    for (const field of struct.fields) {
      if (!isPlainObject(field) || typeof field.name !== 'string' || typeof field.type !== 'string') {
        fail(`${fileName}: struct "${struct.name}" has malformed field entry`);
      }
    }
  }

  for (const enumDef of abi.enums ?? []) {
    if (!isPlainObject(enumDef)) {
      fail(`${fileName}: each enum entry must be an object`);
    }
    if (typeof enumDef.name !== 'string' || enumDef.name.trim() === '') {
      fail(`${fileName}: enum entry missing "name"`);
    }
    if (!Array.isArray(enumDef.variants)) {
      fail(`${fileName}: enum "${enumDef.name}" missing "variants" array`);
    }
    for (const variant of enumDef.variants) {
      if (!isPlainObject(variant) || typeof variant.name !== 'string' || variant.name.trim() === '') {
        fail(`${fileName}: enum "${enumDef.name}" has malformed variant entry`);
      }
    }
  }
}

/**
 * Resolve an ABI type descriptor (string or object) into a TypeScript type
 * expression. Supports:
 *   - scalar names ("u32", "address", ...)
 *   - "Option<T>", "Vec<T>", "Result<T, E>", "Map<K, V>"
 *   - object descriptors: { type: "option", value: ... },
 *     { type: "vec", element: ... }, { type: "map", key: ..., value: ... },
 *     { type: "tuple", elements: [...] }, { type: "custom", name: "..." }
 */
function resolveType(typeDesc, knownTypes, context) {
  if (typeof typeDesc === 'string') {
    const trimmed = typeDesc.trim();
    if (trimmed === '') {
      fail(`${context}: empty type descriptor`);
    }

    if (Object.prototype.hasOwnProperty.call(SCALAR_TYPE_MAP, trimmed)) {
      return SCALAR_TYPE_MAP[trimmed];
    }

    const genericMatch = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)<(.+)>$/);
    if (genericMatch) {
      const [, outer, innerRaw] = genericMatch;
      const innerParts = splitGenericArgs(innerRaw);
      switch (outer.toLowerCase()) {
        case 'option':
          if (innerParts.length !== 1) {
            fail(`${context}: Option expects 1 type argument, got ${innerParts.length}`);
          }
          return `${resolveType(innerParts[0], knownTypes, context)} | null`;
        case 'vec':
          if (innerParts.length !== 1) {
            fail(`${context}: Vec expects 1 type argument, got ${innerParts.length}`);
          }
          return `Array<${resolveType(innerParts[0], knownTypes, context)}>`;
        case 'result': {
          if (innerParts.length !== 2) {
            fail(`${context}: Result expects 2 type arguments, got ${innerParts.length}`);
          }
          const ok = resolveType(innerParts[0], knownTypes, context);
          const err = resolveType(innerParts[1], knownTypes, context);
          return `{ ok: ${ok} } | { err: ${err} }`;
        }
        case 'map': {
          if (innerParts.length !== 2) {
            fail(`${context}: Map expects 2 type arguments, got ${innerParts.length}`);
          }
          const k = resolveType(innerParts[0], knownTypes, context);
          const v = resolveType(innerParts[1], knownTypes, context);
          return `Map<${k}, ${v}>`;
        }
        default:
          fail(`${context}: unsupported generic type "${outer}"`);
      }
    }

    if (knownTypes.has(trimmed)) {
      return trimmed;
    }

    // Unknown custom type: emit a reference so the generated file still
    // compiles if the type is declared elsewhere; but flag it in a comment.
    return trimmed;
  }

  if (isPlainObject(typeDesc)) {
    const kind = typeof typeDesc.type === 'string' ? typeDesc.type.toLowerCase() : '';
    switch (kind) {
      case 'option':
        return `${resolveType(typeDesc.value, knownTypes, context)} | null`;
      case 'vec':
        return `Array<${resolveType(typeDesc.element, knownTypes, context)}>`;
      case 'map':
        return `Map<${resolveType(typeDesc.key, knownTypes, context)}, ${resolveType(
          typeDesc.value,
          knownTypes,
          context,
        )}>`;
      case 'tuple': {
        if (!Array.isArray(typeDesc.elements)) {
          fail(`${context}: tuple descriptor missing "elements" array`);
        }
        const elements = typeDesc.elements.map((el) => resolveType(el, knownTypes, context));
        return `[${elements.join(', ')}]`;
      }
      case 'custom': {
        if (typeof typeDesc.name !== 'string' || typeDesc.name.trim() === '') {
          fail(`${context}: custom type descriptor missing "name"`);
        }
        return typeDesc.name;
      }
      default:
        if (typeof typeDesc.type === 'string') {
          return resolveType(typeDesc.type, knownTypes, context);
        }
        fail(`${context}: unsupported type descriptor object`);
    }
  }

  fail(`${context}: invalid type descriptor`);
}

function splitGenericArgs(raw) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of raw) {
    if (ch === '<') depth += 1;
    if (ch === '>') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim() !== '') {
    parts.push(current.trim());
  }
  return parts;
}

function generateForAbi(abi, fileName) {
  const lines = [];
  const knownTypes = new Set();

  for (const struct of abi.structs ?? []) {
    knownTypes.add(struct.name);
  }
  for (const enumDef of abi.enums ?? []) {
    knownTypes.add(enumDef.name);
  }

  lines.push(`// ---------------------------------------------------------------------------`);
  lines.push(`// ABI: ${abi.name} (version ${abi.version})`);
  lines.push(`// Source: ${fileName}`);
  lines.push(`// ---------------------------------------------------------------------------`);
  lines.push('');

  for (const struct of abi.structs ?? []) {
    lines.push(`export interface ${struct.name} {`);
    for (const field of struct.fields) {
      const tsType = resolveType(
        field.type,
        knownTypes,
        `${fileName}: struct ${struct.name} field ${field.name}`,
      );
      lines.push(`  ${safePropertyKey(field.name)}: ${tsType};`);
    }
    lines.push('}');
    lines.push('');
  }

  for (const enumDef of abi.enums ?? []) {
    lines.push(`export type ${enumDef.name} =`);
    if (enumDef.variants.length === 0) {
      lines.push('  never;');
    } else {
      enumDef.variants.forEach((variant, index) => {
        const suffix = index === enumDef.variants.length - 1 ? ';' : '';
        const value = variant.value !== undefined ? variant.value : variant.name;
        lines.push(`  | ${JSON.stringify(value)}${suffix}`);
      });
    }
    lines.push('');
  }

  for (const fn of abi.functions ?? []) {
    const fnName = toCamelCase(fn.name);
    const args = (fn.inputs ?? []).map((input) => {
      const tsType = resolveType(
        input.type,
        knownTypes,
        `${fileName}: function ${fn.name} input ${input.name}`,
      );
      const argName = isValidIdentifier(input.name) ? input.name : `arg_${toCamelCase(input.name)}`;
      return `${argName}: ${tsType}`;
    });

    let returnType = 'void';
    if (Array.isArray(fn.outputs) && fn.outputs.length > 0) {
      const resolved = fn.outputs.map((output, idx) =>
        resolveType(
          output.type,
          knownTypes,
          `${fileName}: function ${fn.name} output #${idx}`,
        ),
      );
      returnType = resolved.length === 1 ? resolved[0] : `[${resolved.join(', ')}]`;
    }

    lines.push(`export function ${fnName}(${args.join(', ')}): ${returnType};`);
    lines.push('');
  }

  return lines.join('\n');
}

async function main() {
  if (!existsSync(ABIS_DIR)) {
    fail(`ABI directory not found: ${ABIS_DIR}`);
  }

  const cargoVersion = await readCargoVersion();

  const entries = await readdir(ABIS_DIR, { withFileTypes: true });
  const abiFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => entry.name)
    .sort();

  if (abiFiles.length === 0) {
    fail(`No ABI JSON files found in ${ABIS_DIR}`);
  }

  const abiDocs = [];
  for (const fileName of abiFiles) {
    const fullPath = path.join(ABIS_DIR, fileName);
    let raw;
    try {
      raw = await readFile(fullPath, 'utf8');
    } catch (err) {
      fail(`${fileName}: unable to read file (${err.message})`);
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      fail(`${fileName}: invalid JSON (${err.message})`);
    }

    validateAbi(parsed, fileName);

    if (parsed.version !== cargoVersion) {
      fail(
        `${fileName}: ABI version "${parsed.version}" does not match Cargo.toml version "${cargoVersion}"`,
      );
    }

    abiDocs.push({ fileName, abi: parsed });
  }

  const header = [
    '// AUTO-GENERATED FILE — DO NOT EDIT.',
    '// Generated by scripts/gen-types.mjs from packages/stellar/src/abis/*.json',
    `// ABI version: ${cargoVersion}`,
    '',
  ].join('\n');

  const body = abiDocs.map(({ fileName, abi }) => generateForAbi(abi, fileName)).join('\n');

  const output = `${header}\n${body.trimEnd()}\n`;

  await mkdir(ABIS_DIR, { recursive: true });

  let existing = null;
  if (existsSync(OUTPUT_FILE)) {
    existing = await readFile(OUTPUT_FILE, 'utf8');
  }

  if (existing === output) {
    console.log(`gen-types: ${path.relative(ROOT, OUTPUT_FILE)} is up to date.`);
    return;
  }

  await writeFile(OUTPUT_FILE, output, 'utf8');
  console.log(
    `gen-types: wrote ${path.relative(ROOT, OUTPUT_FILE)} (${abiDocs.length} ABI file(s), version ${cargoVersion}).`,
  );
}

main().catch((err) => {
  if (err instanceof AbiError) {
    console.error(`gen-types: ERROR: ${err.message}`);
  } else {
    console.error('gen-types: unexpected error:', err);
  }
  process.exit(1);
});