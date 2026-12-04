/**
 * 离线预览：直接读 GLB 文件 → 解析 accessor / 解 PNG → 软件光栅化。
 *
 * 目的不是出图好看，而是把「写出来的文件本身」走一遍：GLB 头、bufferView 偏移、
 * accessor 类型、贴图字节都要被真正用上，能渲染出正常鱼形才说明资产没写错。
 * 只用 Node 内置模块，不联网、不装包。
 *
 *   node scripts/fish-crawler-goby/preview.mjs
 * 产物：scripts/fish-crawler-goby/preview.png（三个视角拼一张）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const FILE = path.join(ROOT, 'assets-src/models/fish/crawler-goby.glb');
const OUT = path.join(HERE, 'preview.png');

// ───────────────────────────── GLB 解析 ─────────────────────────────
const glb = readFileSync(FILE);
if (glb.readUInt32LE(0) !== 0x46546c67) throw new Error('not a GLB: bad magic');
const version = glb.readUInt32LE(4);
const declared = glb.readUInt32LE(8);
if (declared !== glb.length) throw new Error(`GLB length mismatch ${declared} vs ${glb.length}`);
const jsonLen = glb.readUInt32LE(12);
const jsonType = glb.readUInt32LE(16);
if (jsonType !== 0x4e4f534a) throw new Error('first chunk is not JSON');
const json = JSON.parse(glb.subarray(20, 20 + jsonLen).toString('utf8'));
const binOff = 20 + jsonLen;
const binLen = glb.readUInt32LE(binOff);
const binType = glb.readUInt32LE(binOff + 4);
if (binType !== 0x004e4942) throw new Error('second chunk is not BIN');
const bin = glb.subarray(binOff + 8, binOff + 8 + binLen);

const COMP = { 5121: [Uint8Array, 1], 5123: [Uint16Array, 2], 5125: [Uint32Array, 4], 5126: [Float32Array, 4] };
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessor(index) {
  const acc = json.accessors[index];
  const [Ctor, bytes] = COMP[acc.componentType];
  const n = NUM[acc.type];
  const view = json.bufferViews[acc.bufferView];
  const start = (view.byteOffset || 0) + (acc.byteOffset || 0);
  const out = new Float64Array(acc.count * n);
  const stride = view.byteStride || bytes * n;
  for (let i = 0; i < acc.count; i++) {
    for (let k = 0; k < n; k++) {
      const off = start + i * stride + k * bytes;
      let v;
      if (Ctor === Float32Array) v = bin.readFloatLE(off);
      else if (Ctor === Uint16Array) v = bin.readUInt16LE(off);
      else if (Ctor === Uint32Array) v = bin.readUInt32LE(off);
      else v = bin.readUInt8(off);
      out[i * n + k] = v;
    }
  }
  return { data: out, n, count: acc.count, min: acc.min, max: acc.max };
}

const prim = json.meshes[0].primitives[0];
if (prim.mode !== undefined && prim.mode !== 4) throw new Error(`primitive mode ${prim.mode} != TRIANGLES`);
const POS = readAccessor(prim.attributes.POSITION);
const NRM = readAccessor(prim.attributes.NORMAL);
const TEX = readAccessor(prim.attributes.TEXCOORD_0);
const IND = readAccessor(prim.indices);
console.log(`accessors ok: ${POS.count} verts, ${IND.count / 3} tris`);

// ───────────────────────────── PNG 解码 ─────────────────────────────
const image = json.images[0];
if (!image.bufferView && !image.uri) throw new Error('image has neither bufferView nor uri (must be embedded)');
const imgView = json.bufferViews[image.bufferView];
const png = bin.subarray(imgView.byteOffset, imgView.byteOffset + imgView.byteLength);
if (png.readUInt32BE(0) !== 0x89504e47) throw new Error('embedded image is not PNG');

function decodePng(buf) {
  let off = 8;
  let w = 0;
  let h = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error(`bit depth ${bitDepth} unsupported`);
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error(`color type ${colorType} unsupported`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const out = Buffer.alloc(w * h * 3);
  const prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels] : 0;
      const b = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      switch (filter) {
        case 0: break;
        case 1: line[i] = (line[i] + a) & 0xff; break;
        case 2: line[i] = (line[i] + b) & 0xff; break;
        case 3: line[i] = (line[i] + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          line[i] = (line[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
          break;
        }
        default: throw new Error(`bad PNG filter ${filter}`);
      }
    }
    line.copy(prev);
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      if (channels >= 3) {
        out[o] = line[x * channels];
        out[o + 1] = line[x * channels + 1];
        out[o + 2] = line[x * channels + 2];
      } else {
        const g = line[x * channels];
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
      }
    }
  }
  return { w, h, rgb: out };
}

const tex = decodePng(png);
console.log(`texture ok: ${tex.w}x${tex.h} rgb`);
// 调试用：把内嵌图集原样抠出来，方便直接看花纹与分区
writeFileSync(path.join(HERE, 'atlas.png'), encodePng(tex.w, tex.h, tex.rgb));

function sample(u, v) {
  let x = u * tex.w - 0.5;
  let y = v * tex.h - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const wrap = (n, m) => ((n % m) + m) % m;
  const at = (ix, iy) => {
    const o = (wrap(iy, tex.h) * tex.w + wrap(ix, tex.w)) * 3;
    return [tex.rgb[o] / 255, tex.rgb[o + 1] / 255, tex.rgb[o + 2] / 255];
  };
  const a = at(x0, y0);
  const b = at(x0 + 1, y0);
  const c = at(x0, y0 + 1);
  const d = at(x0 + 1, y0 + 1);
  return [0, 1, 2].map(k => (a[k] * (1 - fx) + b[k] * fx) * (1 - fy) + (c[k] * (1 - fx) + d[k] * fx) * fy);
}

// ───────────────────────────── 光栅化 ─────────────────────────────
const VIEWS = [
  { name: 'side', yaw: 0, pitch: 0, basis: 'side' },
  { name: 'three-quarter', yaw: 0.62, pitch: 0.30, basis: 'side' },
  { name: 'top', yaw: 0, pitch: 0, basis: 'top' },
];

const TILE_W = 560;
const TILE_H = 380;
const SS = 2; // 超采样
const CANVAS_W = TILE_W * 3;
const CANVAS_H = TILE_H;

const BGT = [0.055, 0.075, 0.085];
const BGB = [0.015, 0.022, 0.030];
const LIGHT = norm([0.42, 0.80, 0.62]);

let canvas = new Float32Array(CANVAS_W * SS * CANVAS_H * SS * 3);
for (let y = 0; y < CANVAS_H * SS; y++) {
  const t = y / (CANVAS_H * SS);
  for (let x = 0; x < CANVAS_W * SS; x++) {
    const o = (y * CANVAS_W * SS + x) * 3;
    canvas[o] = BGT[0] * (1 - t) + BGB[0] * t;
    canvas[o + 1] = BGT[1] * (1 - t) + BGB[1] * t;
    canvas[o + 2] = BGT[2] * (1 - t) + BGB[2] * t;
  }
}

function norm(a) {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

function rotate(p, yaw, pitch) {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const x1 = p[0] * cy + p[2] * sy;
  const z1 = -p[0] * sy + p[2] * cy;
  const y1 = p[1] * cp - z1 * sp;
  const z2 = p[1] * sp + z1 * cp;
  return [x1, y1, z2];
}

VIEWS.forEach((view, vi) => {
  const basis = view.basis === 'top'
    ? { r: [1, 0, 0], u: [0, 0, 1], d: [0, -1, 0] }
    : { r: [1, 0, 0], u: [0, 1, 0], d: [0, 0, -1] };

  const P = [];
  for (let i = 0; i < POS.count; i++) {
    const p = rotate([POS.data[i * 3], POS.data[i * 3 + 1], POS.data[i * 3 + 2]], view.yaw, view.pitch);
    P.push(p);
  }
  const R = P.map(p => [dot(p, basis.r), dot(p, basis.u), dot(p, basis.d)]);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const q of R) {
    minX = Math.min(minX, q[0]);
    maxX = Math.max(maxX, q[0]);
    minY = Math.min(minY, q[1]);
    maxY = Math.max(maxY, q[1]);
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const scale = Math.min((TILE_W * 0.84 * SS) / spanX, (TILE_H * 0.84 * SS) / spanY);
  const cx = (vi * TILE_W + TILE_W / 2) * SS;
  const cy = TILE_H / 2 * SS;
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  const sx = R.map(q => cx + (q[0] - midX) * scale);
  const sy = R.map(q => cy - (q[1] - midY) * scale);
  const sz = R.map(q => q[2]);
  const depth = new Float32Array(CANVAS_W * SS * CANVAS_H * SS).fill(Infinity);

  for (let t = 0; t < IND.count; t += 3) {
    const i0 = IND.data[t];
    const i1 = IND.data[t + 1];
    const i2 = IND.data[t + 2];
    const x0 = sx[i0], y0 = sy[i0], x1 = sx[i1], y1 = sy[i1], x2 = sx[i2], y2 = sy[i2];
    const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (Math.abs(area) < 1e-9) continue;
    const minPx = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
    const maxPx = Math.min(CANVAS_W * SS - 1, Math.ceil(Math.max(x0, x1, x2)));
    const minPy = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
    const maxPy = Math.min(CANVAS_H * SS - 1, Math.ceil(Math.max(y0, y1, y2)));

    const n0 = [NRM.data[i0 * 3], NRM.data[i0 * 3 + 1], NRM.data[i0 * 3 + 2]];
    const n1 = [NRM.data[i1 * 3], NRM.data[i1 * 3 + 1], NRM.data[i1 * 3 + 2]];
    const n2 = [NRM.data[i2 * 3], NRM.data[i2 * 3 + 1], NRM.data[i2 * 3 + 2]];
    const uv0 = [TEX.data[i0 * 2], TEX.data[i0 * 2 + 1]];
    const uv1 = [TEX.data[i1 * 2], TEX.data[i1 * 2 + 1]];
    const uv2 = [TEX.data[i2 * 2], TEX.data[i2 * 2 + 1]];

    for (let py = minPy; py <= maxPy; py++) {
      for (let px = minPx; px <= maxPx; px++) {
        const w0 = ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py)) / area;
        const w1 = ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const z = w0 * sz[i0] + w1 * sz[i1] + w2 * sz[i2];
        const di = py * CANVAS_W * SS + px;
        if (z >= depth[di]) continue;
        depth[di] = z;

        let nx = w0 * n0[0] + w1 * n1[0] + w2 * n2[0];
        let ny = w0 * n0[1] + w1 * n1[1] + w2 * n2[1];
        let nz = w0 * n0[2] + w1 * n1[2] + w2 * n2[2];
        const nl = Math.hypot(nx, ny, nz) || 1;
        nx /= nl; ny /= nl; nz /= nl;
        const nd = rotate([nx, ny, nz], view.yaw, view.pitch);
        // 双面：法线朝观察者
        const viewDir = [-basis.d[0], -basis.d[1], -basis.d[2]];
        const facing = dot(nd, viewDir);
        const s = facing < 0 ? -1 : 1;

        const u = w0 * uv0[0] + w1 * uv1[0] + w2 * uv2[0];
        const v = w0 * uv0[1] + w1 * uv1[1] + w2 * uv2[1];
        const albedo = sample(((u % 1) + 1) % 1, ((v % 1) + 1) % 1);
        // 贴图是 sRGB：先转线性再打光，否则中间调会整体发灰白
        const lin = albedo.map(c => Math.pow(c, 2.2));

        const lam = Math.max(0, s * dot(nd, LIGHT));
        const rim = Math.pow(1 - Math.abs(facing), 3);
        const shade = 0.26 + 0.74 * Math.pow(lam, 0.95) + 0.22 * rim;
        const o = (py * CANVAS_W * SS + px) * 3;
        canvas[o] = lin[0] * shade;
        canvas[o + 1] = lin[1] * shade * 0.99;
        canvas[o + 2] = lin[2] * shade * 0.94;
      }
    }
  }
  console.log(`view ${view.name}: span ${(spanX * 100).toFixed(2)} x ${(spanY * 100).toFixed(2)} cm, scale ${scale.toFixed(0)} px/m`);
});

// 下采样 + 输出
const out = Buffer.alloc(CANVAS_W * CANVAS_H * 3);
for (let y = 0; y < CANVAS_H; y++) {
  for (let x = 0; x < CANVAS_W; x++) {
    let r = 0, g = 0, b = 0;
    for (let dy = 0; dy < SS; dy++) {
      for (let dx = 0; dx < SS; dx++) {
        const o = ((y * SS + dy) * CANVAS_W * SS + (x * SS + dx)) * 3;
        r += canvas[o];
        g += canvas[o + 1];
        b += canvas[o + 2];
      }
    }
    const n = SS * SS;
    const o = (y * CANVAS_W + x) * 3;
    const tone = c => Math.round(Math.min(1, Math.pow(Math.max(0, c) / n, 1 / 2.2)) * 255);
    out[o] = tone(r);
    out[o + 1] = tone(g);
    out[o + 2] = tone(b);
  }
}

// ───────────────────────────── PNG 编码 ─────────────────────────────
function encodePng(w, h, rgb) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw, { level: 9 });
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  const crc = buf => {
    let c = 0xffffffff;
    for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc(body), 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

writeFileSync(OUT, encodePng(CANVAS_W, CANVAS_H, out));
console.log(`wrote ${path.relative(ROOT, OUT)} (${CANVAS_W}x${CANVAS_H})`);
