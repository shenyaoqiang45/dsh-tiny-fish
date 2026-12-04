import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGlb } from '../scripts/lib/glb.mjs';

const script = fileURLToPath(new URL('../scripts/fish-crawler-goby/bake-photo-orientation.mjs', import.meta.url));

function fixture(extraNodeProperties = {}) {
  const bin = Buffer.alloc(32);
  [1, 2, 3, 0, 1, 0, 0.25, 0.75].forEach((value, i) => bin.writeFloatLE(value, i * 4));
  const json = {
    asset: { version: '2.0' },
    nodes: [{ mesh: 0, rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2], ...extraNodeProperties }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 } }] }],
    accessors: [
      { bufferView: 0, byteOffset: 0, componentType: 5126, count: 1, type: 'VEC3' },
      { bufferView: 0, byteOffset: 12, componentType: 5126, count: 1, type: 'VEC3' },
      { bufferView: 0, byteOffset: 24, componentType: 5126, count: 1, type: 'VEC2' },
    ],
    bufferViews: [{ buffer: 0, byteLength: 32, byteStride: 32 }],
    buffers: [{ byteLength: 32 }],
  };
  const raw = Buffer.from(JSON.stringify(json));
  const jsonChunk = Buffer.concat([raw, Buffer.alloc((4 - raw.length % 4) % 4, 0x20)]);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(20 + jsonChunk.length + 8 + bin.length, 8);
  header.writeUInt32LE(jsonChunk.length, 12);
  header.writeUInt32LE(0x4e4f534a, 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(bin.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonChunk, binHeader, bin]);
}

test('photo orientation bakes interleaved position and normal without changing UVs', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'goby-photo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'input.glb');
  const output = path.join(dir, 'output.glb');
  await writeFile(input, fixture());
  execFileSync(process.execPath, [script, input, output]);
  const { json, bin } = parseGlb(await readFile(output));
  assert.equal(json.nodes[0].rotation, undefined);
  const values = Array.from({ length: 8 }, (_, i) => bin.readFloatLE(i * 4));
  for (const [actual, expected] of values.map((value, i) => [value, [1, -3, 2, 0, 0, 1, 0.25, 0.75][i]])) {
    assert.ok(Math.abs(actual - expected) < 1e-6);
  }
  for (let i = 0; i < 3; i++) {
    assert.equal(json.accessors[0].min[i], values[i]);
    assert.equal(json.accessors[0].max[i], values[i]);
  }
});

test('photo orientation rejects an unsupported additional node transform', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'goby-photo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'input.glb');
  await writeFile(input, fixture({ translation: [1, 0, 0] }));
  assert.throws(() => execFileSync(process.execPath, [script, input, path.join(dir, 'output.glb')], { stdio: 'pipe' }));
});
