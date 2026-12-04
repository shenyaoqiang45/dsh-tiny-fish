import { readFile, writeFile } from 'node:fs/promises';
import { parseGlb } from '../lib/glb.mjs';

const [input, output] = process.argv.slice(2);
if (!input || !output || input === output) {
  throw new Error('Usage: node bake-photo-orientation.mjs <input.glb> <output.glb>');
}

const { json, bin } = parseGlb(await readFile(input));
if (!bin || json.nodes?.length !== 1 || json.meshes?.length !== 1 ||
    json.nodes[0].mesh !== 0 || !json.nodes[0].rotation ||
    json.nodes[0].translation || json.nodes[0].scale || json.nodes[0].matrix ||
    json.meshes[0].primitives.length !== 1) {
  throw new Error('Expected one rotated mesh node without other transforms');
}

const node = json.nodes[0];
const primitive = json.meshes[0].primitives[0];
const [qx, qy, qz, qw] = node.rotation;
function rotate(x, y, z) {
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  return [
    x + qw * tx + qy * tz - qz * ty,
    y + qw * ty + qz * tx - qx * tz,
    z + qw * tz + qx * ty - qy * tx,
  ];
}

for (const name of ['POSITION', 'NORMAL']) {
  const accessor = json.accessors[primitive.attributes[name]];
  const view = json.bufferViews[accessor.bufferView];
  if (accessor.componentType !== 5126 || accessor.type !== 'VEC3' ||
      accessor.sparse || view.buffer !== 0) {
    throw new Error(`Unsupported ${name} accessor`);
  }
  const start = (view.byteOffset || 0) + (accessor.byteOffset || 0);
  const stride = view.byteStride || 12;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < accessor.count; i++) {
    const offset = start + i * stride;
    const p = rotate(bin.readFloatLE(offset), bin.readFloatLE(offset + 4), bin.readFloatLE(offset + 8));
    for (let axis = 0; axis < 3; axis++) {
      bin.writeFloatLE(p[axis], offset + axis * 4);
      const value = bin.readFloatLE(offset + axis * 4);
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    }
  }
  if (name === 'POSITION') {
    accessor.min = min;
    accessor.max = max;
  }
}
delete node.rotation;

const pad4 = length => (4 - length % 4) % 4;
const rawJson = Buffer.from(JSON.stringify(json));
const jsonChunk = Buffer.concat([rawJson, Buffer.alloc(pad4(rawJson.length), 0x20)]);
const binChunk = Buffer.concat([bin, Buffer.alloc(pad4(bin.length))]);
const header = Buffer.alloc(20);
header.writeUInt32LE(0x46546c67, 0);
header.writeUInt32LE(2, 4);
header.writeUInt32LE(20 + jsonChunk.length + 8 + binChunk.length, 8);
header.writeUInt32LE(jsonChunk.length, 12);
header.writeUInt32LE(0x4e4f534a, 16);
const binHeader = Buffer.alloc(8);
binHeader.writeUInt32LE(binChunk.length, 0);
binHeader.writeUInt32LE(0x004e4942, 4);
await writeFile(output, Buffer.concat([header, jsonChunk, binHeader, binChunk]));
console.log(`Wrote ${output}`);
