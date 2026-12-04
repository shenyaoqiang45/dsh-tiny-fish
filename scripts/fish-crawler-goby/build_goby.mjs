#!/usr/bin/env node
// 爬地虎（子陵吻虾虎 Rhinogobius giurinus）——程序化生成单网格内嵌贴图 GLB。
// 只用 Node 内置模块：自己写 glTF/GLB、自己编码 PNG，不联网、不读参考图、无三方依赖。
// 协作接口（由 src/fish.js 决定，改这里之前先看那三处）：
//   1. 单网格、材质名不得含 fin/eye（bodyBounds 会把这些网格排除在包围盒外）
//   2. 姿态：物体空间 +X 为前进方向、+Y 向上、原点在几何中心；引擎 normalize() 会把最长轴转到 +X
//   3. 泳姿由顶点行波给出：贴图 UV 的 v 方向要与身体上下对应，否则摆动会被拉成花边
// 输出备选程序化模型，不覆盖照片重建的正式资产。

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OUT = path.join(HERE, 'procedural-goby.glb');

const TEX = 512; // 512 足够：5.5 cm 的鱼在缸里只占几十像素
const TARGET_LEN = 0.055; // 出文件的体长（米），与清单 params.targetLength 一致

// ───────────────────────── 数学小工具 ─────────────────────────
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const lerp = (a, b, t) => a + (b - a) * t;
function smooth(e0, e1, x) {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}
const mix = (a, b, t) => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

// 单调三次插值（Fritsch–Carlson）：形体剖面用它，过冲少，不会在吻端/尾柄处鼓包
function pchip(xs, ys, x) {
  const n = xs.length;
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let i = 0;
  while (i < n - 2 && x > xs[i + 1]) i += 1;
  const h = xs[i + 1] - xs[i];
  const t = (x - xs[i]) / h;
  const d0 = i > 0 ? (ys[i + 1] - ys[i - 1]) / (xs[i + 1] - xs[i - 1]) : (ys[i + 1] - ys[i]) / h;
  const d1 = i < n - 2 ? (ys[i + 2] - ys[i]) / (xs[i + 2] - xs[i]) : (ys[i + 1] - ys[i]) / h;
  const m0 = (ys[i + 1] - ys[i]) / h;
  const p0 = (3 * m0 - 2 * d0 - d1) * h;
  const p1 = (d0 + d1 - 2 * m0) * h;
  const t2 = t * t;
  const t3 = t2 * t;
  return ys[i] + d0 * (x - xs[i]) + p0 * t2 + p1 * t3;
}

// ───────────────────────── 形体剖面 ─────────────────────────
// s 沿身体 0(吻端)..1(尾柄)，x = s-0.5。单位米。
const S_END = 0.84; // 身体到 s=0.84 结束，后面的尾巴由尾鳍补上
// 虾虎形体要点：头大而宽扁（头宽≈头高甚至略宽）、吻端钝圆不收尖、
// 鳃后躯干转侧扁（高>宽）、尾柄明显收窄。旧剖面是均匀雪茄形，所以看着像蝌蚪。
const S_KEY = [0, 0.02, 0.05, 0.095, 0.16, 0.26, 0.38, 0.50, 0.62, 0.74, 0.82, 0.84];
const H_KEY = [0.100, 0.110, 0.120, 0.126, 0.132, 0.134, 0.126, 0.112, 0.096, 0.080, 0.066, 0.058];
const W_KEY = [0.088, 0.102, 0.116, 0.128, 0.134, 0.122, 0.102, 0.082, 0.062, 0.046, 0.036, 0.030];
const H = (s) => pchip(S_KEY, H_KEY, s);
const W = (s) => pchip(S_KEY, W_KEY, s);
const Y_AXIS = 0.004; // 体中轴略高于几何中心
const halfW = (s) => W(s) / 2;
const axisY = () => Y_AXIS;
const topAt = (s) => axisY(s) + H(s) / 2;
const botAt = (s) => axisY(s) - H(s) / 2;

const M = 32; // 环向分段；环形闭合靠自己复制首列，避免贴图在接缝处拉花
const NB = 74; // 纵向环数

// 横截面：超椭圆。背侧略尖(p=2.0)，腹侧更方(p=2.6)让鱼贴着砂子
function ringPointAt(s, th) {
  const cy = Math.cos(th);
  const sy = Math.sin(th);
  // 按背腹选指数（不是左右）：背侧圆、腹侧方扁，贴砂的底栖体型
  const p = sy >= 0 ? 2.1 : 3.0;
  const e = 2 / p;
  const rw = halfW(s);
  const rh = H(s) / 2;
  const y = axisY(s) + rh * Math.sign(sy) * Math.pow(Math.abs(sy), e);
  const z = rw * Math.sign(cy) * Math.pow(Math.abs(cy), e);
  return [s - 0.5, y, z];
}
const ringPoint = (s, m) => ringPointAt(s, (m / M) * Math.PI * 2);

// ───────────────────────── 图集布局 ─────────────────────────
// 身体占 u∈[0, 0.78]，右边一列是鳍和眼睛的小图。
// 所有花纹都写成 (u, t) 的函数，t = |v-0.5|*2（v=0/1 都是背脊，v=0.5 是腹面），
// 所以哪怕贴图上下翻转，深背浅腹也不会颠倒。
const PATCH = {
  caudal: [0.800, 0.898, 0.015, 0.175],
  dorsal1: [0.800, 0.898, 0.195, 0.315],
  dorsal2: [0.800, 0.898, 0.335, 0.455],
  anal: [0.800, 0.898, 0.475, 0.595],
  pect: [0.800, 0.898, 0.615, 0.755],
  pelv: [0.800, 0.898, 0.775, 0.915],
  eye: [0.918, 0.995, 0.030, 0.107],
};
const uvIn = (p, a, b) => [lerp(p[0], p[1], a), lerp(p[2], p[3], b)];

// ───────────────────────── 调色板（sRGB 0..1） ─────────────────────────
// r-g 必须 < 0.07：引擎片元里对小丑鱼做的暖色校正会把偏红的鱼染灰粉
// 野生子陵吻虾虎是土黄褐 + 深褐斑，整体比旧版奶白色深一档
const BELLY = [0.73, 0.70, 0.56];
const FLANK_LO = [0.62, 0.57, 0.42];
const FLANK = [0.46, 0.42, 0.28];
const BACK = [0.215, 0.205, 0.13];
const DARK = [0.115, 0.11, 0.08];
const MARGIN = [0.15, 0.14, 0.10];
const GUTTER = [0.18, 0.17, 0.12];

// ───────────────────────── 噪声 ─────────────────────────
function hash2(x, y) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, y) {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi);
  const b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1);
  const d = hash2(xi + 1, yi + 1);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}
function fbm(x, y, oct) {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  for (let i = 0; i < oct; i++) {
    sum += amp * vnoise(x * f, y * f);
    f *= 2.07;
    amp *= 0.5;
  }
  return sum;
}

// 体侧横带位置（沿 u）。子陵吻虾虎的横带不整齐，wob 让它歪一点
const BARS = [0.105, 0.175, 0.245, 0.315, 0.385, 0.455, 0.525, 0.595, 0.665, 0.725];

function paintBody(u, v) {
  const t = Math.abs(v - 0.5) * 2; // 0=腹面 1=背脊
  const n1 = fbm(u * 26, t * 9, 3) - 0.5;
  const n2 = fbm(u * 7 + 11, t * 4, 2) - 0.5;

  let c = mix(BELLY, FLANK_LO, smooth(0.02, 0.40, t));
  c = mix(c, FLANK, smooth(0.30, 0.72, t));
  c = mix(c, BACK, smooth(0.62, 1.0, t));
  c = c.map((x, i) => x * (0.94 + 0.12 * n1) + 0.035 * n2 * (i === 2 ? 0.6 : 1));

  // 体侧横带：深浅相间的鞍状斑。真实虾虎的横带宽窄不一、歪斜断续，
  // 大幅 wob + 逐带变宽 + 强 breakup，避免旧版那种等距"斑马纹"
  let bar = 0;
  let soft = 0;
  for (const b of BARS) {
    const wob = 0.024 * (fbm(u * 18 + b * 7, 0.5, 2) - 0.5);
    const bw = 0.013 + 0.009 * hash2(Math.round(b * 100), 7); // 每条带宽窄不一
    const d = (u - (b + wob)) / bw;
    const breakup = 0.30 + 0.70 * fbm(t * 5.5 + b * 13, b * 3.1, 2);
    bar += Math.exp(-d * d) * breakup;
    soft += Math.exp(-Math.pow(d / 2.4, 2));
  }
  const barMask = smooth(0.40, 0.86, t) * (1 - 0.30 * smooth(0.70, 0.95, u));
  c = mix(c, DARK, clamp01(0.72 * bar * barMask + 0.14 * soft * barMask));

  // 虫纹斑块：背侧大片的云状深斑，是虾虎"迷彩"的主要来源
  const blotch = fbm(u * 9.5 + 31, t * 5.2 + 7, 3);
  const blotchMask = smooth(0.52, 0.72, blotch) * smooth(0.55, 0.95, t);
  c = mix(c, DARK, 0.40 * blotchMask);

  // 体侧中部一行断续短斑（子陵吻虾虎的典型纹路）
  let dash = 0;
  for (const b of BARS) {
    const d = (u - (b + 0.045)) / 0.018;
    dash += Math.exp(-d * d);
  }
  const dashMask = Math.exp(-Math.pow((t - 0.46) / 0.145, 2));
  c = mix(c, DARK, clamp01(0.34 * dash * dashMask));

  // 头部：吻端到鳃盖整体压深一点，鳃盖后缘有一道浅色
  const head = 1 - smooth(0.07, 0.145, u);
  c = mix(c, BACK, 0.30 * head * smooth(0.25, 0.95, t));
  c = mix(c, BELLY, 0.35 * smooth(0.128, 0.152, u) * (1 - smooth(0.155, 0.175, u)) * (1 - t * 0.5));

  // 腹面浅但不死白，压住一切
  c = mix(c, BELLY, 0.42 * (1 - smooth(0.05, 0.30, t)));

  // 侧线：体侧中部一条浅线
  const ll = Math.exp(-Math.pow((t - 0.52) / 0.035, 2)) * smooth(0.10, 0.20, u) * (1 - smooth(0.66, 0.76, u));
  c = mix(c, [0.80, 0.76, 0.62], 0.22 * ll);

  // 尾部暗斑（尾柄基部）
  const spot = Math.exp(-Math.pow((u - 0.735) / 0.030, 2)) * Math.exp(-Math.pow((t - 0.62) / 0.20, 2));
  c = mix(c, DARK, 0.45 * spot);

  return c.map((x) => clamp01(x));
}

// 鳍：半透明的橄榄色，鳍条更浅、边缘更暗
function paintFin(name, a, b) {
  const base = {
    caudal: [0.40, 0.38, 0.31],
    dorsal1: [0.34, 0.32, 0.26],
    dorsal2: [0.37, 0.35, 0.29],
    anal: [0.40, 0.38, 0.31],
    pect: [0.44, 0.41, 0.34],
    pelv: [0.42, 0.39, 0.32],
  }[name];
  const rays = 0.5 + 0.5 * Math.cos(a * Math.PI * 2 * 26); // 鳍条
  let c = [
    base[0] * (1 + 0.10 * rays),
    base[1] * (1 + 0.09 * rays),
    base[2] * (1 + 0.08 * rays),
  ];
  c = mix(c, DARK, 0.38 * (1 - smooth(0.02, 0.22, b))); // 基部压暗，视觉上接到身上
  c = mix(c, MARGIN, 0.55 * smooth(0.74, 1.0, b)); // 外缘暗边
  // 背鳍/尾鳍上零星的深色小斑
  const fleck = fbm(a * 30, b * 14, 2);
  c = mix(c, DARK, 0.22 * smooth(0.62, 0.9, fleck) * smooth(0.2, 0.7, b));
  return c;
}

function paintEye(pu, pv) {
  const r = Math.hypot(pu - 0.5, pv - 0.5) * 2;
  if (r < 0.40) return [0.035, 0.033, 0.038];
  if (r > 0.90) return [0.34, 0.31, 0.22]; // 外圈是眼周皮肤，不是黑环
  const t = (r - 0.40) / 0.50;
  return mix([0.10, 0.095, 0.10], [0.62, 0.55, 0.34], Math.pow(t, 0.7));
}

// ───────────────────────── 贴图 ─────────────────────────
function makeTex(n) {
  const px = Buffer.alloc(n * n * 3, 0);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n;
      const v = (y + 0.5) / n;
      let c;
      if (u <= 0.79) {
        c = paintBody(u, v);
      } else {
        c = GUTTER;
        for (const k of Object.keys(PATCH)) {
          const p = PATCH[k];
          if (u >= p[0] && u <= p[1] && v >= p[2] && v <= p[3]) {
            const a = (u - p[0]) / (p[1] - p[0]);
            const b = (v - p[2]) / (p[3] - p[2]);
            c = k === 'eye' ? paintEye(a, b) : paintFin(k, a, b);
            break;
          }
        }
      }
      const o = (y * n + x) * 3;
      px[o] = Math.round(clamp01(c[0]) * 255);
      px[o + 1] = Math.round(clamp01(c[1]) * 255);
      px[o + 2] = Math.round(clamp01(c[2]) * 255);
    }
  }
  return encodePNG(n, n, px);
}

// ───────────────────────── PNG 编码 ─────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodePNG(w, h, rgb) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ───────────────────────── 几何装配 ─────────────────────────
const V = []; // 位置
const UV = []; // 贴图坐标
const T = []; // 三角面索引

function addSurface(verts, uvs, tris, outward) {
  const base = V.length / 3;
  for (let i = 0; i < verts.length; i++) {
    V.push(verts[i][0], verts[i][1], verts[i][2]);
    UV.push(uvs[i][0], uvs[i][1]);
  }
  if (outward) {
    let ax = 0;
    let ay = 0;
    let az = 0;
    for (let i = 0; i < tris.length; i += 3) {
      const p0 = verts[tris[i]];
      const p1 = verts[tris[i + 1]];
      const p2 = verts[tris[i + 2]];
      const n = cross(sub3(p1, p0), sub3(p2, p0));
      ax += n[0];
      ay += n[1];
      az += n[2];
    }
    if (ax * outward[0] + ay * outward[1] + az * outward[2] < 0) {
      for (let i = 0; i < tris.length; i += 3) {
        const t = tris[i + 1];
        tris[i + 1] = tris[i + 2];
        tris[i + 2] = t;
      }
    }
  }
  for (let i = 0; i < tris.length; i++) T.push(base + tris[i]);
}

// 平面参数网格 → 三角面
function grid(nu, nv, fn) {
  const verts = [];
  const uvs = [];
  const tris = [];
  for (let i = 0; i < nu; i++) {
    for (let j = 0; j < nv; j++) {
      const a = i / (nu - 1);
      const b = j / (nv - 1);
      const r = fn(a, b);
      verts.push(r.p);
      uvs.push(r.uv);
    }
  }
  for (let i = 0; i < nu - 1; i++) {
    for (let j = 0; j < nv - 1; j++) {
      const a0 = i * nv + j;
      const a1 = a0 + nv;
      tris.push(a0, a1, a0 + 1, a1, a1 + 1, a0 + 1);
    }
  }
  return { verts, uvs, tris };
}

// ───────────────────────── 身体 ─────────────────────────
{
  const verts = [];
  const uvs = [];
  for (let i = 0; i < NB; i++) {
    const s = (S_END * i) / (NB - 1);
    for (let m = 0; m <= M; m++) {
      const p = ringPoint(s, m % M);
      verts.push(p);
      uvs.push([0.004 + (s / S_END) * 0.772, m / M]);
    }
  }
  const tris = [];
  const row = M + 1;
  for (let i = 0; i < NB - 1; i++) {
    for (let m = 0; m < M; m++) {
      const a = i * row + m;
      const b = a + row;
      tris.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  addSurface(verts, uvs, tris, null);
}

// 吻端封口：一个中心点拉成扇面，朝 -X
{
  const tip = [-0.5 - 0.002, axisY(0), 0];
  const verts = [tip];
  const uvs = [[0.001, 0.5]];
  for (let m = 0; m < M; m++) {
    verts.push(ringPoint(0, m));
    uvs.push([0.004, m / M]);
  }
  const tris = [];
  for (let m = 0; m < M; m++) tris.push(0, 1 + ((m + 1) % M), 1 + m);
  addSurface(verts, uvs, tris, [-1, 0, 0]);
}

// 尾柄封口：朝 +X，藏在尾鳍根部里
{
  const tip = [S_END - 0.5 + 0.001, axisY(S_END), 0];
  const verts = [tip];
  const uvs = [[0.777, 0.5]];
  for (let m = 0; m < M; m++) {
    verts.push(ringPoint(S_END, m));
    uvs.push([0.776, m / M]);
  }
  const tris = [];
  for (let m = 0; m < M; m++) tris.push(0, 1 + m, 1 + ((m + 1) % M));
  addSurface(verts, uvs, tris, [1, 0, 0]);
}

// 鳍：从基边线长到外缘，b 为 0..1 的半径
function addFin(name, baseFn, edgeFn, nA, nB) {
  const P = PATCH[name];
  const { verts, uvs, tris } = grid(nA, nB, (a, b) => {
    const B = baseFn(a);
    const E = edgeFn(a);
    const k = Math.pow(b, 0.92);
    return {
      p: [lerp(B[0], E[0], k), lerp(B[1], E[1], k), lerp(B[2], E[2], k)],
      uv: uvIn(P, a, b),
    };
  });
  addSurface(verts, uvs, tris, null);
  return name;
}

// 第一背鳍：小三角，峰偏前
addFin(
  'dorsal1',
  (a) => [lerp(0.355, 0.468, a) - 0.5, topAt(lerp(0.355, 0.468, a)), 0],
  (a) => {
    const s = lerp(0.355, 0.468, a);
    const up = 0.140 * Math.pow(Math.sin(Math.PI * Math.pow(a, 0.72)), 1.05);
    return [s - 0.5 + 0.055 * a * a, topAt(s) + up, 0];
  },
  12,
  6,
);

// 第二背鳍：更长更矮，后缘略圆
addFin(
  'dorsal2',
  (a) => [lerp(0.495, 0.628, a) - 0.5, topAt(lerp(0.495, 0.628, a)), 0],
  (a) => {
    const s = lerp(0.495, 0.628, a);
    const up = 0.100 * Math.pow(Math.sin(Math.PI * a), 0.85);
    return [s - 0.5 + 0.020 * a, topAt(s) + up, 0];
  },
  12,
  6,
);

// 臀鳍
addFin(
  'anal',
  (a) => [lerp(0.500, 0.665, a) - 0.5, botAt(lerp(0.500, 0.665, a)), 0],
  (a) => {
    const s = lerp(0.500, 0.665, a);
    const dn = -0.092 * Math.pow(Math.sin(Math.PI * a), 0.75);
    return [s - 0.5 + 0.030 * a, botAt(s) + dn, 0];
  },
  12,
  6,
);

// 圆尾：以尾柄为轴心向后张开的扇面
{
  const P = PATCH.caudal;
  const HINGE = [S_END - 0.5, axisY(S_END), 0];
  const { verts, uvs, tris } = grid(18, 6, (a, b) => {
    const psi = lerp(-1.42, 1.42, a); // 从背到腹扫过
    const R = 0.185 * (0.90 + 0.10 * Math.cos(psi * 1.7));
    const r0 = 0.014 + 0.010 * Math.cos(psi * 1.4);
    const r = lerp(r0, R, Math.pow(b, 0.95));
    const z = 0.004 * Math.sin(Math.PI * a) * Math.sin(Math.PI * b);
    return {
      p: [HINGE[0] + Math.cos(psi) * r, HINGE[1] + Math.sin(psi) * r, z],
      uv: uvIn(P, a, b),
    };
  });
  addSurface(verts, uvs, tris, null);
}

// 胸鳍：两侧大扇形，鳍面近乎竖直贴着体侧、向后铺开（侧面才看得见）
for (const side of [1, -1]) {
  const s0 = 0.245;
  const O = [-0.5 + s0, axisY(s0) - 0.014, side * (halfW(s0) + 0.002)];
  const N = norm([0.30, 0.42, side * 0.86]);
  const seed = [0.86, -0.35, side * 0.05];
  const dt = dot3(seed, N);
  const e1 = norm([seed[0] - N[0] * dt, seed[1] - N[1] * dt, seed[2] - N[2] * dt]);
  let e2 = norm(cross(N, e1));
  if (e2[1] < 0) e2 = [-e2[0], -e2[1], -e2[2]]; // e2 始终朝上
  const P = PATCH.pect;
  const { verts, uvs, tris } = grid(11, 6, (a, b) => {
    const phi = lerp(-0.95, 0.85, a);
    const R = 0.135 * (0.80 + 0.20 * Math.cos(phi * 0.9));
    const v = lerp(0.06, 1, b);
    const dx = Math.cos(phi) * e1[0] + Math.sin(phi) * e2[0];
    const dy = Math.cos(phi) * e1[1] + Math.sin(phi) * e2[1];
    const dz = Math.cos(phi) * e1[2] + Math.sin(phi) * e2[2];
    const wob = 0.013 * Math.sin(Math.PI * b) * (0.35 + 0.65 * Math.sin(a * Math.PI)); // 向外鼓一点，别像纸片
    return {
      p: [O[0] + R * v * dx + N[0] * wob, O[1] + R * v * dy + N[1] * wob, O[2] + R * v * dz + N[2] * wob],
      uv: uvIn(P, a, b),
    };
  });
  if (side < 0) {
    for (let i = 0; i < tris.length; i += 3) {
      const t = tris[i + 1];
      tris[i + 1] = tris[i + 2];
      tris[i + 2] = t;
    }
  }
  addSurface(verts, uvs, tris, null);
}

// 腹鳍：愈合成小吸盘，贴在腹面靠前
{
  const P = PATCH.pelv;
  const s0 = 0.300;
  const { verts, uvs, tris } = grid(8, 5, (a, b) => {
    const s = s0 + 0.055 * b;
    const th = -Math.PI / 2 + (a - 0.5) * 2.2; // 腹面左右扫
    const p = ringPointAt(s, th);
    const y = p[1] - 0.006 * b; // 略垂在腹面下
    return { p: [p[0], y, p[2] * 1.05], uv: uvIn(P, a, b) };
  });
  addSurface(verts, uvs, tris, [0, -1, 0]);
}

// 眼睛：半球贴在头顶背侧。虾虎眼位高、两眼间距近，这是底栖鱼最显眼的特征，
// th 越接近 π/2 越靠头顶；侧视和俯视都必须看得见
const EYE = { r: 0.0360, s: 0.115, th: 1.22 };
for (const side of [1, -1]) {
  const th = side > 0 ? EYE.th : Math.PI - EYE.th; // 绕环对称，两只眼等高
  const p0 = ringPointAt(EYE.s, th);
  const pS = ringPointAt(EYE.s + 0.010, th);
  const pT = ringPointAt(EYE.s, th + 0.010);
  let n = norm(cross(sub3(pS, p0), sub3(pT, p0)));
  const radial = [p0[0], p0[1] - axisY(EYE.s), p0[2]];
  if (dot3(n, radial) < 0) n = [-n[0], -n[1], -n[2]];
  const t1 = norm(sub3(pS, p0));
  let t2 = norm(cross(n, t1));
  const centre = [p0[0] - n[0] * 0.011, p0[1] - n[1] * 0.011, p0[2] - n[2] * 0.011];
  const P = PATCH.eye;
  const { verts, uvs, tris } = grid(20, 6, (a, b) => {
    const phi = a * Math.PI * 2;
    const rr = b;
    const px = Math.cos(phi) * rr;
    const py = Math.sin(phi) * rr;
    const zz = Math.sqrt(Math.max(0, 1 - px * px - py * py));
    const R = EYE.r;
    const p = [
      centre[0] + t1[0] * px * R + t2[0] * py * R + n[0] * zz * R,
      centre[1] + t1[1] * px * R + t2[1] * py * R + n[1] * zz * R,
      centre[2] + t1[2] * px * R + t2[2] * py * R + n[2] * zz * R,
    ];
    return { p, uv: [lerp(P[0] + 0.002, P[1] - 0.002, 0.5 + px * 0.48), lerp(P[2] + 0.002, P[3] - 0.002, 0.5 + py * 0.48)] };
  });
  addSurface(verts, uvs, tris, n);
}

// ───────────────────────── 法线 ─────────────────────────
const nVerts = V.length / 3;
const NORMAL = new Float32Array(nVerts * 3);
for (let i = 0; i < T.length; i += 3) {
  const i0 = T[i];
  const i1 = T[i + 1];
  const i2 = T[i + 2];
  const p0 = [V[i0 * 3], V[i0 * 3 + 1], V[i0 * 3 + 2]];
  const p1 = [V[i1 * 3], V[i1 * 3 + 1], V[i1 * 3 + 2]];
  const p2 = [V[i2 * 3], V[i2 * 3 + 1], V[i2 * 3 + 2]];
  const n = cross(sub3(p1, p0), sub3(p2, p0));
  for (const idx of [i0, i1, i2]) {
    NORMAL[idx * 3] += n[0];
    NORMAL[idx * 3 + 1] += n[1];
    NORMAL[idx * 3 + 2] += n[2];
  }
}
for (let i = 0; i < nVerts; i++) {
  const l = Math.hypot(NORMAL[i * 3], NORMAL[i * 3 + 1], NORMAL[i * 3 + 2]) || 1;
  NORMAL[i * 3] /= l;
  NORMAL[i * 3 + 1] /= l;
  NORMAL[i * 3 + 2] /= l;
}

// ───────────────────────── 居中并缩到计划体长 ─────────────────────────
// 引擎 normalize() 会把最长轴缩放到 params.targetLength，所以这里只需要居中、
// 让最长轴就是体长轴即可。这里仍居中处理，免得预览与实缸位置不一致。
{
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < nVerts; i++) {
    const x = V[i * 3];
    const y = V[i * 3 + 1];
    const z = V[i * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const cz = (minZ + maxZ) / 2;
  const longest0 = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
  const k = TARGET_LEN / longest0; // 建模在单位空间里做，出文件时换算成米
  for (let i = 0; i < nVerts; i++) {
    V[i * 3] = (V[i * 3] - cx) * k;
    V[i * 3 + 1] = (V[i * 3 + 1] - cy) * k;
    V[i * 3 + 2] = (V[i * 3 + 2] - cz) * k;
  }
  const size = [(maxX - minX) * k, (maxY - minY) * k, (maxZ - minZ) * k];
  console.log(
    `  bounds     ${(size[0] * 100).toFixed(2)} x ${(size[1] * 100).toFixed(2)} x ${(size[2] * 100).toFixed(2)} cm`,
  );
  const longest = Math.max(...size);
  const shortest = Math.min(...size);
  console.log(`  longest/shortest ${(longest / shortest).toFixed(2)} (need >= 1.6)`);
}

// ───────────────────────── GLB 打包 ─────────────────────────
const png = makeTex(TEX);

const posBuf = Buffer.alloc(nVerts * 12);
const nrmBuf = Buffer.alloc(nVerts * 12);
const uvBuf = Buffer.alloc(nVerts * 8);
for (let i = 0; i < nVerts; i++) {
  posBuf.writeFloatLE(V[i * 3], i * 12);
  posBuf.writeFloatLE(V[i * 3 + 1], i * 12 + 4);
  posBuf.writeFloatLE(V[i * 3 + 2], i * 12 + 8);
  nrmBuf.writeFloatLE(NORMAL[i * 3], i * 12);
  nrmBuf.writeFloatLE(NORMAL[i * 3 + 1], i * 12 + 4);
  nrmBuf.writeFloatLE(NORMAL[i * 3 + 2], i * 12 + 8);
  uvBuf.writeFloatLE(UV[i * 2], i * 8);
  uvBuf.writeFloatLE(UV[i * 2 + 1], i * 8 + 4);
}
const use32 = nVerts > 65535;
const idxBuf = Buffer.alloc(T.length * (use32 ? 4 : 2));
for (let i = 0; i < T.length; i++) {
  if (use32) idxBuf.writeUInt32LE(T[i], i * 4);
  else idxBuf.writeUInt16LE(T[i], i * 2);
}

const pad4 = (n) => (4 - (n % 4)) % 4;
const parts = [];
const views = [];
let offset = 0;
function addView(buf, target) {
  const pad = pad4(buf.length);
  const view = { buffer: 0, byteOffset: offset, byteLength: buf.length };
  if (target) view.target = target;
  views.push(view);
  parts.push(buf);
  if (pad) parts.push(Buffer.alloc(pad, 0));
  offset += buf.length + pad;
  return views.length - 1;
}
const vPos = addView(posBuf, 34962);
const vNrm = addView(nrmBuf, 34962);
const vUv = addView(uvBuf, 34962);
const vIdx = addView(idxBuf, 34963);
const vImg = addView(png, 0);
const bin = Buffer.concat(parts);

const minP = [Infinity, Infinity, Infinity];
const maxP = [-Infinity, -Infinity, -Infinity];
for (let i = 0; i < nVerts; i++) {
  for (let k = 0; k < 3; k++) {
    minP[k] = Math.min(minP[k], V[i * 3 + k]);
    maxP[k] = Math.max(maxP[k], V[i * 3 + k]);
  }
}

const json = {
  asset: { version: '2.0', generator: 'irisgreen tinyfish custom fish builder' },
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [{ name: 'crawler-goby', mesh: 0 }],
  meshes: [
    {
      name: 'crawler-goby',
      primitives: [
        {
          attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
          indices: 3,
          material: 0,
          mode: 4,
        },
      ],
    },
  ],
  materials: [
    {
      name: 'goby_skin', // 不能含 fin/eye：bodyBounds 会排除这些网格
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 0,
        roughnessFactor: 0.62,
      },
      doubleSided: true, // 鳍是单面片，双面渲染才两面都看得见
    },
  ],
  textures: [{ sampler: 0, source: 0 }],
  samplers: [{ magFilter: 9729, minFilter: 9987, wrapS: 10497, wrapT: 33071 }],
  images: [{ bufferView: vImg, mimeType: 'image/png' }],
  accessors: [
    { bufferView: vPos, componentType: 5126, count: nVerts, type: 'VEC3', min: minP, max: maxP },
    { bufferView: vNrm, componentType: 5126, count: nVerts, type: 'VEC3' },
    { bufferView: vUv, componentType: 5126, count: nVerts, type: 'VEC2' },
    { bufferView: vIdx, componentType: use32 ? 5125 : 5123, count: T.length, type: 'SCALAR' },
  ],
  bufferViews: views,
  buffers: [{ byteLength: bin.length }],
};

let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
jsonBuf = Buffer.concat([jsonBuf, Buffer.alloc(pad4(jsonBuf.length), 0x20)]); // 用空格补齐，JSON 仍合法
const binPadded = Buffer.concat([bin, Buffer.alloc(pad4(bin.length), 0)]);

const header = Buffer.alloc(12);
header.writeUInt32LE(0x46546c67, 0); // 'glTF'
header.writeUInt32LE(2, 4);
header.writeUInt32LE(12 + 8 + jsonBuf.length + 8 + binPadded.length, 8);
const jsonHdr = Buffer.alloc(8);
jsonHdr.writeUInt32LE(jsonBuf.length, 0);
jsonHdr.writeUInt32LE(0x4e4f534a, 4); // 'JSON'
const binHdr = Buffer.alloc(8);
binHdr.writeUInt32LE(binPadded.length, 0);
binHdr.writeUInt32LE(0x004e4942, 4); // 'BIN'

const glb = Buffer.concat([header, jsonHdr, jsonBuf, binHdr, binPadded]);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, glb);

console.log(`wrote ${path.relative(ROOT, OUT)}`);
console.log(`  bytes      ${glb.length}`);
console.log(`  texture    ${TEX}px png ${png.length} bytes`);
console.log(`  vertices   ${nVerts}  triangles ${T.length / 3}  indices32 ${use32}`);
