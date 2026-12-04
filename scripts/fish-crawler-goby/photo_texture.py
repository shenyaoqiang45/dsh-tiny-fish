#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
爬地虎（子陵吻虾虎）正式版：从用户拖入的三张标本照（左侧面 / 俯视 / 右侧面）
生成颜色贴图，重打包 crawler-goby.glb。几何与 build_goby.mjs 完全一致（同一套
剖面与鳍生成器的 Python 移植），只替换贴图。

流程：
  1. 移植形体生成器 → 顶点（含变换），与 GLB 内 POSITION 的 min/max 对账
  2. 照片抠背景 → 轮廓包络 → 仿射标定（侧面两张 y≈C+D·modelY，俯视 z≈E+F·modelZ）
  3. 按图集布局逐像素采样：体侧→侧面照、背脊→俯视照、腹面→腹线合成、
     竖直鳍→侧面照、胸鳍→两张侧面照均值、眼睛→侧面照瞳孔对齐
  4. 缸内校色：r-g 压到 ≤0.07（引擎 texturedSwimMaterial 的暖色校正阈值）、
     中性高光压 10%、饱和度 ×1.05
  5. 重打包 GLB（几何字节原样保留）

只读工作区内文件，不联网。运行：python scripts/fish-crawler-goby/photo_texture.py
"""
import json
import math
import struct
import sys
import zlib
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
GLB_PATH = ROOT / "assets-src" / "models" / "fish" / "crawler-goby.glb"
REF_DIR = ROOT / "assets-src" / "source" / "fish" / "crawler-goby" / "references"
TEX_N = 1024

# ───────────────────────── 形体剖面（移植自 build_goby.mjs） ─────────────────────────
S_END = 0.84
S_KEY = [0, 0.02, 0.05, 0.095, 0.16, 0.26, 0.38, 0.50, 0.62, 0.74, 0.82, 0.84]
H_KEY = [0.100, 0.110, 0.120, 0.126, 0.132, 0.134, 0.126, 0.112, 0.096, 0.080, 0.066, 0.058]
W_KEY = [0.088, 0.102, 0.116, 0.128, 0.134, 0.122, 0.102, 0.082, 0.062, 0.046, 0.036, 0.030]
Y_AXIS = 0.004
TARGET_LEN = 0.055


def clamp01(x):
    return 0.0 if x < 0 else (1.0 if x > 1 else x)


def pchip(xs, ys, x):
    n = len(xs)
    if x <= xs[0]:
        return ys[0]
    if x >= xs[n - 1]:
        return ys[n - 1]
    i = 0
    while i < n - 2 and x > xs[i + 1]:
        i += 1
    h = xs[i + 1] - xs[i]
    t = (x - xs[i]) / h
    d0 = (ys[i + 1] - ys[i - 1]) / (xs[i + 1] - xs[i - 1]) if i > 0 else (ys[i + 1] - ys[i]) / h
    d1 = (ys[i + 2] - ys[i]) / (xs[i + 2] - xs[i]) if i < n - 2 else (ys[i + 1] - ys[i]) / h
    m0 = (ys[i + 1] - ys[i]) / h
    p0 = (3 * m0 - 2 * d0 - d1) * h
    p1 = (d0 + d1 - 2 * m0) * h
    return ys[i] + d0 * (x - xs[i]) + p0 * t * t + p1 * t * t * t


H = lambda s: pchip(S_KEY, H_KEY, s)
W = lambda s: pchip(S_KEY, W_KEY, s)
topAt = lambda s: Y_AXIS + H(s) / 2
botAt = lambda s: Y_AXIS - H(s) / 2


def ring_point(s, th):
    cy = math.cos(th)
    sy = math.sin(th)
    p = 2.1 if sy >= 0 else 3.0
    e = 2.0 / p
    rw = W(s) / 2
    rh = H(s) / 2
    y = Y_AXIS + rh * math.copysign(abs(sy) ** e, sy)
    z = rw * math.copysign(abs(cy) ** e, cy)
    return (s - 0.5, y, z)


def norm3(a):
    l = math.sqrt(sum(c * c for c in a)) or 1.0
    return [c / l for c in a]


def cross3(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def dot3(a, b):
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def lerp(a, b, t):
    return a + (b - a) * t


def lerp3(a, b, t):
    return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]


# 图集布局（与 build_goby.mjs 相同）
PATCH = {
    "caudal": [0.800, 0.898, 0.015, 0.175],
    "dorsal1": [0.800, 0.898, 0.195, 0.315],
    "dorsal2": [0.800, 0.898, 0.335, 0.455],
    "anal": [0.800, 0.898, 0.475, 0.595],
    "pect": [0.800, 0.898, 0.615, 0.755],
    "pelv": [0.800, 0.898, 0.775, 0.915],
    "eye": [0.918, 0.995, 0.030, 0.107],
}


def fin_pos(name, a, b, side=1):
    """鳍上 (a,b) 点的模型空间坐标，公式与 build_goby.mjs 一致。"""
    k = b ** 0.92
    if name == "dorsal1":
        s = lerp(0.355, 0.468, a)
        up = 0.140 * math.sin(math.pi * a ** 0.72) ** 1.05
        base = [s - 0.5, topAt(s), 0]
        edge = [s - 0.5 + 0.055 * a * a, topAt(s) + up, 0]
        return lerp3(base, edge, k)
    if name == "dorsal2":
        s = lerp(0.495, 0.628, a)
        up = 0.100 * math.sin(math.pi * a) ** 0.85
        base = [s - 0.5, topAt(s), 0]
        edge = [s - 0.5 + 0.020 * a, topAt(s) + up, 0]
        return lerp3(base, edge, k)
    if name == "anal":
        s = lerp(0.500, 0.665, a)
        dn = -0.092 * math.sin(math.pi * a) ** 0.75
        base = [s - 0.5, botAt(s), 0]
        edge = [s - 0.5 + 0.030 * a, botAt(s) + dn, 0]
        return lerp3(base, edge, k)
    if name == "caudal":
        hinge = [S_END - 0.5, Y_AXIS, 0]
        psi = lerp(-1.42, 1.42, a)
        R = 0.185 * (0.90 + 0.10 * math.cos(psi * 1.7))
        r0 = 0.014 + 0.010 * math.cos(psi * 1.4)
        r = lerp(r0, R, b ** 0.95)
        z = 0.004 * math.sin(math.pi * a) * math.sin(math.pi * b)
        return [hinge[0] + math.cos(psi) * r, hinge[1] + math.sin(psi) * r, z]
    if name == "pect":
        s0 = 0.245
        O = [-0.5 + s0, Y_AXIS - 0.014, side * (W(s0) / 2 + 0.002)]
        N = norm3([0.30, 0.42, side * 0.86])
        seed = [0.86, -0.35, side * 0.05]
        dt = dot3(seed, N)
        e1 = norm3([seed[0] - N[0] * dt, seed[1] - N[1] * dt, seed[2] - N[2] * dt])
        e2 = norm3(cross3(N, e1))
        if e2[1] < 0:
            e2 = [-e2[0], -e2[1], -e2[2]]
        phi = lerp(-0.95, 0.85, a)
        R = 0.135 * (0.80 + 0.20 * math.cos(phi * 0.9))
        v = lerp(0.06, 1, b)
        d = [math.cos(phi) * e1[i] + math.sin(phi) * e2[i] for i in range(3)]
        wob = 0.013 * math.sin(math.pi * b) * (0.35 + 0.65 * math.sin(a * math.pi))
        return [O[i] + R * v * d[i] + N[i] * wob for i in range(3)]
    if name == "pelv":
        s0 = 0.300
        s = s0 + 0.055 * b
        th = -math.pi / 2 + (a - 0.5) * 2.2
        p = ring_point(s, th)
        return [p[0], p[1] - 0.006 * b, p[2] * 1.05]
    raise ValueError(name)


EYE = {"r": 0.0360, "s": 0.115, "th": 1.22}


def eye_frame(side):
    th = EYE["th"] if side > 0 else math.pi - EYE["th"]
    p0 = ring_point(EYE["s"], th)
    pS = ring_point(EYE["s"] + 0.010, th)
    pT = ring_point(EYE["s"], th + 0.010)
    n = norm3(cross3([pS[i] - p0[i] for i in range(3)], [pT[i] - p0[i] for i in range(3)]))
    radial = [p0[0], p0[1] - Y_AXIS, p0[2]]
    if dot3(n, radial) < 0:
        n = [-c for c in n]
    t1 = norm3([pS[i] - p0[i] for i in range(3)])
    t2 = norm3(cross3(n, t1))
    centre = [p0[i] - n[i] * 0.011 for i in range(3)]
    return centre, t1, t2, n


def eye_pos(side, a, b):
    centre, t1, t2, n = eye_frame(side)
    phi = a * math.pi * 2
    px = math.cos(phi) * b
    py = math.sin(phi) * b
    zz = math.sqrt(max(0.0, 1 - px * px - py * py))
    R = EYE["r"]
    return [centre[i] + t1[i] * px * R + t2[i] * py * R + n[i] * zz * R for i in range(3)]


# ───────────────────────── 生成全部顶点（模型空间 → GLB 空间） ─────────────────────────
def build_vertices():
    verts = []
    M, NB = 32, 74
    for i in range(NB):
        s = S_END * i / (NB - 1)
        for m in range(M + 1):
            verts.append(ring_point(s, (m % M) / M * math.pi * 2))
    verts.append([-0.5 - 0.002, Y_AXIS, 0])  # 吻端封口
    for m in range(M):
        verts.append(ring_point(0, m / M * math.pi * 2))
    verts.append([S_END - 0.5 + 0.001, Y_AXIS, 0])  # 尾柄封口
    for m in range(M):
        verts.append(ring_point(S_END, m / M * math.pi * 2))
    for name, nA, nB in [("dorsal1", 12, 6), ("dorsal2", 12, 6), ("anal", 12, 6)]:
        for i in range(nA):
            for j in range(nB):
                verts.append(fin_pos(name, i / (nA - 1), j / (nB - 1)))
    for i in range(18):  # caudal
        for j in range(6):
            verts.append(fin_pos("caudal", i / 17, j / 5))
    for side in (1, -1):  # pect
        for i in range(11):
            for j in range(6):
                verts.append(fin_pos("pect", i / 10, j / 5, side))
    for i in range(8):  # pelv
        for j in range(5):
            verts.append(fin_pos("pelv", i / 7, j / 4))
    for side in (1, -1):  # eye
        for i in range(20):
            for j in range(6):
                verts.append(eye_pos(side, i / 19, j / 5))
    arr = np.array(verts, dtype=np.float64)
    mins = arr.min(axis=0)
    maxs = arr.max(axis=0)
    center = (mins + maxs) / 2
    longest = float((maxs - mins).max())
    k = TARGET_LEN / longest
    glb = (arr - center) * k
    return glb, center, k


GLB_V, MODEL_CENTER, K = build_vertices()
GMIN = GLB_V.min(axis=0)
GMAX = GLB_V.max(axis=0)


def to_glb(p):
    return [(p[i] - MODEL_CENTER[i]) * K for i in range(3)]


# ───────────────────────── GLB 解析 ─────────────────────────
def parse_glb(path):
    data = path.read_bytes()
    magic, version, length = struct.unpack_from("<III", data, 0)
    assert magic == 0x46546C67 and length == len(data), "bad GLB"
    json_len, json_type = struct.unpack_from("<II", data, 12)
    assert json_type == 0x4E4F534A
    meta = json.loads(data[20:20 + json_len].decode("utf8"))
    bin_off = 20 + json_len
    bin_len, bin_type = struct.unpack_from("<II", data, bin_off)
    assert bin_type == 0x004E4942
    binbuf = data[bin_off + 8:bin_off + 8 + bin_len]
    return meta, binbuf


META, BINBUF = parse_glb(GLB_PATH)
prim = META["meshes"][0]["primitives"][0]


def read_accessor(idx):
    acc = META["accessors"][idx]
    view = META["bufferViews"][acc["bufferView"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    n = {"SCALAR": 1, "VEC2": 2, "VEC3": 3}[acc["type"]]
    comp = acc["componentType"]
    fmt = {5126: "f", 5123: "H", 5125: "I", 5121: "B"}[comp]
    size = struct.calcsize(fmt)
    out = []
    for i in range(acc["count"]):
        off = start + i * size * n
        out.append(struct.unpack_from("<" + fmt * n, BINBUF, off))
    return np.array(out, dtype=np.float64)


POS = read_accessor(prim["attributes"]["POSITION"])
pm = POS.min(axis=0)
px = POS.max(axis=0)
print(f"GLB verts {len(POS)}  accessor min {np.round(pm, 5).tolist()} max {np.round(px, 5).tolist()}")
print(f"ported bbox    min {np.round(GMIN, 5).tolist()} max {np.round(GMAX, 5).tolist()}")
assert np.allclose(pm, GMIN, atol=2e-4) and np.allclose(px, GMAX, atol=2e-4), "ported geometry mismatch"
print("geometry port OK (bbox matches GLB accessors)")

# ───────────────────────── 照片处理 ─────────────────────────
def load_photo(name):
    img = Image.open(REF_DIR / name).convert("RGB")
    arr = np.asarray(img).astype(np.float64)
    h, w, _ = arr.shape
    border = np.concatenate([
        arr[:30].reshape(-1, 3), arr[-30:].reshape(-1, 3),
        arr[:, :30].reshape(-1, 3), arr[:, -30:].reshape(-1, 3),
    ])
    bg = np.median(border, axis=0)
    dist = np.sqrt(((arr - bg) ** 2).sum(axis=2))
    mask = dist > 24
    mimg = Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.MedianFilter(5))
    mask = np.asarray(mimg) > 127
    ys, xs = np.nonzero(mask)
    bbox = (xs.min(), xs.max(), ys.min(), ys.max())
    tops = np.full(w, np.nan)
    bots = np.full(w, np.nan)
    for x in range(w):
        col = np.nonzero(mask[:, x])[0]
        if len(col):
            tops[x] = col.min()
            bots[x] = col.max()
    return dict(name=name, img=arr, mask=mask, bbox=bbox, tops=tops, bots=bots, w=w, h=h)


SIDE_L = load_photo("side-left.png")
SIDE_R = load_photo("side-right.png")
DORSAL = load_photo("dorsal.png")
for p in (SIDE_L, SIDE_R, DORSAL):
    print(f"{p['name']}: {p['w']}x{p['h']} bbox x[{p['bbox'][0]},{p['bbox'][1]}] y[{p['bbox'][2]},{p['bbox'][3]}]")


# x 方向包络（GLB 空间）：bin → min/max y、min/max z
def envelope(axis_vals, other_vals, nbin=4000):
    lo, hi = axis_vals.min(), axis_vals.max()
    idx = np.clip(((axis_vals - lo) / (hi - lo + 1e-12) * (nbin - 1)).astype(int), 0, nbin - 1)
    bmin = np.full(nbin, np.inf)
    bmax = np.full(nbin, -np.inf)
    np.minimum.at(bmin, idx, other_vals)
    np.maximum.at(bmax, idx, other_vals)
    xs = lo + (np.arange(nbin) + 0.5) / nbin * (hi - lo)
    valid = np.isfinite(bmin) & np.isfinite(bmax)
    # 空 bin 用相邻有效值插值填补
    bmin = np.interp(xs, xs[valid], bmin[valid])
    bmax = np.interp(xs, xs[valid], bmax[valid])
    return xs, bmin, bmax


EX, EY_MIN, EY_MAX = envelope(GLB_V[:, 0], GLB_V[:, 1])
_, EZ_MIN, EZ_MAX = envelope(GLB_V[:, 0], GLB_V[:, 2])


def env_interp(xs, vals, x):
    return float(np.interp(x, xs, vals))


def fit_side(photo):
    """photo y ≈ C + D·(glb y)；x ≈ A + B·(glb x)。x 用 bbox，y 用轮廓最小二乘。"""
    x0, x1 = photo["bbox"][0], photo["bbox"][1]
    B = (x1 - x0) / (GMAX[0] - GMIN[0])
    A = x0 - B * GMIN[0]
    envs, obs = [], []
    for xp in range(x0, x1 + 1, 2):
        top, bot = photo["tops"][xp], photo["bots"][xp]
        if math.isnan(top):
            continue
        gx = (xp - A) / B
        if gx < GMIN[0] or gx > GMAX[0]:
            continue
        envs += [env_interp(EX, EY_MAX, gx), env_interp(EX, EY_MIN, gx)]
        obs += [top, bot]
    envs = np.array(envs)
    obs = np.array(obs)
    G = np.stack([np.ones_like(envs), envs], axis=1)
    (C, D), *_ = np.linalg.lstsq(G, obs, rcond=None)
    resid = obs - (C + D * envs)
    print(f"{photo['name']}: A={A:.1f} B={B:.2f}px/u C={C:.1f} D={D:.2f}px/u rmse={np.sqrt((resid**2).mean()):.1f}px")
    return A, B, C, D


def fit_dorsal(photo):
    x0, x1 = photo["bbox"][0], photo["bbox"][1]
    B = (x1 - x0) / (GMAX[0] - GMIN[0])
    A = x0 - B * GMIN[0]
    envs, obs = [], []
    for xp in range(x0, x1 + 1, 2):
        top, bot = photo["tops"][xp], photo["bots"][xp]
        if math.isnan(top):
            continue
        gx = (xp - A) / B
        if gx < GMIN[0] or gx > GMAX[0]:
            continue
        envs += [env_interp(EX, EZ_MIN, gx), env_interp(EX, EZ_MAX, gx)]
        obs += [top, bot]
    envs = np.array(envs)
    obs = np.array(obs)
    G = np.stack([np.ones_like(envs), envs], axis=1)
    (E, F), *_ = np.linalg.lstsq(G, obs, rcond=None)
    resid = obs - (E + F * envs)
    print(f"{photo['name']}: A={A:.1f} B={B:.2f}px/u E={E:.1f} F={F:.2f}px/u rmse={np.sqrt((resid**2).mean()):.1f}px")
    return A, B, E, F


CAL_L = fit_side(SIDE_L)
CAL_R = fit_side(SIDE_R)
CAL_D = fit_dorsal(DORSAL)


def bilinear(img, xs, ys):
    h, w, _ = img.shape
    xs = np.clip(xs, 0, w - 1.001)
    ys = np.clip(ys, 0, h - 1.001)
    x0 = np.floor(xs).astype(int)
    y0 = np.floor(ys).astype(int)
    fx = xs - x0
    fy = ys - y0
    c00 = img[y0, x0]
    c10 = img[y0, x0 + 1]
    c01 = img[y0 + 1, x0]
    c11 = img[y0 + 1, x0 + 1]
    return (c00 * (1 - fx)[..., None] + c10 * fx[..., None]) * (1 - fy)[..., None] + \
           (c01 * (1 - fx)[..., None] + c11 * fx[..., None]) * fy[..., None]


def in_mask(photo, xs, ys):
    xi = np.clip(np.round(xs).astype(int), 0, photo["w"] - 1)
    yi = np.clip(np.round(ys).astype(int), 0, photo["h"] - 1)
    return photo["mask"][yi, xi]


# ───────────────────────── 腹面合成色轨（沿腹线内侧采样两张侧面照） ─────────────────────────
def belly_track():
    ss = np.linspace(0.02, S_END - 0.01, 160)
    cols = []
    axis_gy = (Y_AXIS - MODEL_CENTER[1]) * K
    for cal, photo in ((CAL_L, SIDE_L), (CAL_R, SIDE_R)):
        A, B, C, D = cal
        pts = np.array([ring_point(s, math.pi * 1.5) for s in ss])  # 腹面最低点
        g = (pts - MODEL_CENTER) * K
        xs = A + B * g[:, 0]
        g_in = g[:, 1] + (axis_gy - g[:, 1]) * 0.35  # 往体轴收 35%，避开背景边缘
        ys = C + D * g_in
        cols.append(bilinear(photo["img"], xs, ys))
    track = np.mean(cols, axis=0)
    # 平滑
    kernel = np.ones(9) / 9
    track = np.apply_along_axis(lambda c: np.convolve(c, kernel, mode="same"), 0, track)
    return ss, track


BELLY_SS, BELLY_COL = belly_track()


def belly_color(s_arr):
    return np.stack([np.interp(s_arr, BELLY_SS, BELLY_COL[:, i]) for i in range(3)], axis=-1)


# ───────────────────────── 图集组装 ─────────────────────────
atlas = np.zeros((TEX_N, TEX_N, 3), dtype=np.float64)
GUTTER = np.array([0.18, 0.17, 0.12]) * 255
atlas[:] = GUTTER


def put(u, v, rgb):
    x = min(max(int(u * TEX_N), 0), TEX_N - 1)
    y = min(max(int(v * TEX_N), 0), TEX_N - 1)
    atlas[y, x] = rgb


def smooth(a, b, x):
    t = clamp01((x - a) / (b - a))
    return t * t * (3 - 2 * t)


# 身体区（u∈[0,0.79]）矢量化采样
bx0, bx1 = 0, int(0.79 * TEX_N)
us = (np.arange(bx0, bx1) + 0.5) / TEX_N
vs = (np.arange(TEX_N) + 0.5) / TEX_N
UU, VV = np.meshgrid(us, vs)
SS = np.clip((UU - 0.004) / 0.772 * S_END, 0, S_END)
TH = VV * math.pi * 2
CY, SY = np.cos(TH), np.sin(TH)
E = np.where(SY >= 0, 2.0 / 2.1, 2.0 / 3.0)
ZN = np.sign(CY) * np.abs(CY) ** E
YN = np.sign(SY) * np.abs(SY) ** E
HW = np.array([W(s) for s in SS[0]])[None, :] * 0.5
HH = np.array([H(s) for s in SS[0]])[None, :] * 0.5
YM = Y_AXIS + HH * YN
ZM = HW * ZN
XM = SS - 0.5
GX = (XM - MODEL_CENTER[0]) * K
GY = (YM - MODEL_CENTER[1]) * K
GZ = (ZM - MODEL_CENTER[2]) * K

w_flank = np.vectorize(lambda f: smooth(-0.25, 0.25, f))(np.abs(ZN) - np.abs(YN))
w_vert = 1 - w_flank
w_back = w_vert * (YN > 0)
w_belly = w_vert * (YN <= 0)

A, B, C, D = CAL_L
xL = A + B * GX
yL = C + D * GY
A2, B2, C2, D2 = CAL_R
xR = A2 + B2 * GX
yR = C2 + D2 * GY
colL = bilinear(SIDE_L["img"], xL, yL)
colR = bilinear(SIDE_R["img"], xR, yR)
mL = in_mask(SIDE_L, xL, yL)
mR = in_mask(SIDE_R, xR, yR)
belly = belly_color(SS)
left_pick = np.where(mL[..., None], colL, np.where(mR[..., None], colR, belly))
right_pick = np.where(mR[..., None], colR, np.where(mL[..., None], colL, belly))
flank_col = np.where((GZ >= 0)[..., None], left_pick, right_pick)  # +z 用左照、-z 用右照

Ad, Bd, Ed, Fd = CAL_D
xD = Ad + Bd * GX
yD = Ed + Fd * GZ
colD = bilinear(DORSAL["img"], xD, yD)
mD = in_mask(DORSAL, xD, yD)
back_col = np.where(mD[..., None], colD, flank_col)  # 俯视缺失处退回侧照

belly_col = belly_color(SS)

body = w_flank[..., None] * flank_col + w_back[..., None] * back_col + w_belly[..., None] * belly_col
atlas[:, bx0:bx1] = body
print("body region sampled")

# 竖直鳍（dorsal1/dorsal2/anal/caudal）：z≈0 平面，两张侧面照同位置均值
for name in ("dorsal1", "dorsal2", "anal", "caudal"):
    P = PATCH[name]
    n0, n1 = int(P[0] * TEX_N), int(P[1] * TEX_N)
    m0, m1 = int(P[2] * TEX_N), int(P[3] * TEX_N)
    samples = []
    for j in range(m0, m1):
        b = (j + 0.5) / TEX_N
        b = (b - P[2]) / (P[3] - P[2])
        row = []
        for i in range(n0, n1):
            a = (i + 0.5) / TEX_N
            a = (a - P[0]) / (P[1] - P[0])
            p = to_glb(fin_pos(name, a, b))
            c = []
            for cal, photo in ((CAL_L, SIDE_L), (CAL_R, SIDE_R)):
                A, B, C, D = cal
                px_, py_ = A + B * p[0], C + D * p[1]
                c.append((px_, py_, photo))
            col = []
            for px_, py_, photo in c:
                col.append(bilinear(photo["img"], np.array([px_]), np.array([py_]))[0])
            col = np.mean(col, axis=0)
            row.append(col)
        samples.append(row)
    atlas[m0:m1, n0:n1] = np.array(samples)
    print(f"fin {name} sampled")

# 胸鳍：两张侧面照分别按各自侧的几何采样后均值（左右鳍共用一张 patch）
P = PATCH["pect"]
n0, n1 = int(P[0] * TEX_N), int(P[1] * TEX_N)
m0, m1 = int(P[2] * TEX_N), int(P[3] * TEX_N)
rows = []
for j in range(m0, m1):
    b = ((j + 0.5) / TEX_N - P[2]) / (P[3] - P[2])
    row = []
    for i in range(n0, n1):
        a = ((i + 0.5) / TEX_N - P[0]) / (P[1] - P[0])
        cols = []
        for side, cal, photo in ((1, CAL_L, SIDE_L), (-1, CAL_R, SIDE_R)):
            p = to_glb(fin_pos("pect", a, b, side))
            A, B, C, D = cal
            cols.append(bilinear(photo["img"], np.array([A + B * p[0]]), np.array([C + D * p[1]]))[0])
        row.append(np.mean(cols, axis=0))
    rows.append(row)
atlas[m0:m1, n0:n1] = np.array(rows)
print("fin pect sampled")

# 腹鳍吸盘：腹面合成色，略深一点
P = PATCH["pelv"]
n0, n1 = int(P[0] * TEX_N), int(P[1] * TEX_N)
m0, m1 = int(P[2] * TEX_N), int(P[3] * TEX_N)
rows = []
for j in range(m0, m1):
    b = ((j + 0.5) / TEX_N - P[2]) / (P[3] - P[2])
    s = 0.300 + 0.055 * b
    col = belly_color(np.array([s]))[0] * 0.95
    rows.append([col for _ in range(n0, n1)])
atlas[m0:m1, n0:n1] = np.array(rows)
print("fin pelv synthesized")

# 眼睛：左侧照。标定中心 → 在搜索窗内找暗瞳孔质心对齐
P = PATCH["eye"]
n0, n1 = int(P[0] * TEX_N), int(P[1] * TEX_N)
m0, m1 = int(P[2] * TEX_N), int(P[3] * TEX_N)
A, B, C, D = CAL_L
eye_c = to_glb(eye_frame(1)[0])
ex, ey = A + B * eye_c[0], C + D * eye_c[1]
win = int(0.036 * K * B * 0.9) or 12
ys, xs = np.nonzero(SIDE_L["mask"][max(0, int(ey - win)):int(ey + win), max(0, int(ex - win)):int(ex + win)])
luma = SIDE_L["img"][max(0, int(ey - win)):int(ey + win), max(0, int(ex - win)):int(ex + win)]
lum = luma @ np.array([0.2126, 0.7152, 0.0722])
dark = lum < np.percentile(lum, 12)
if dark.any():
    cx = xs[dark.reshape(-1)[: len(xs)]][: dark.sum()] if False else None
    dys, dxs = np.nonzero(dark)
    px_c = max(0, int(ex - win)) + dxs.mean()
    py_c = max(0, int(ey - win)) + dys.mean()
    if abs(px_c - ex) < win * 0.8 and abs(py_c - ey) < win * 0.8:
        ex, ey = px_c, py_c
print(f"eye center photo=({ex:.0f},{ey:.0f})")
RX = EYE["r"] * K * B
RY = EYE["r"] * K * D
rows = []
for j in range(m0, m1):
    pv = (j + 0.5) / TEX_N
    py_ = (pv - (P[2] + 0.002)) / (P[3] - 0.002 - P[2] - 0.002)
    py_ = (py_ - 0.5) / 0.48
    row = []
    for i in range(n0, n1):
        pu = (i + 0.5) / TEX_N
        px_ = (pu - (P[0] + 0.002)) / (P[1] - 0.002 - P[0] - 0.002)
        px_ = (px_ - 0.5) / 0.48
        col = bilinear(SIDE_L["img"], np.array([ex + px_ * RX]), np.array([ey + py_ * RY]))[0]
        row.append(col)
    rows.append(row)
atlas[m0:m1, n0:n1] = np.array(rows)
print("eye patch sampled")

# ───────────────────────── 校色 ─────────────────────────
tex = atlas.copy()
mx = tex.max(axis=2)
mn = tex.min(axis=2)
mean = tex.mean(axis=2, keepdims=True)
tex = mean + (tex - mean) * 1.05  # 饱和度 ×1.05
r = tex[..., 2 - 2]
r = tex[..., 0]
g = tex[..., 1]
rg = r - g
over = rg > 0.07  # 引擎暖色校正阈值（texturedSwimMaterial: smoothstep(0.07,0.30,r-g)）
delta = np.where(over, (rg - 0.07) * 0.5, 0)
tex[..., 0] = np.where(over, r - delta / 2, r)
tex[..., 1] = np.where(over, g + delta / 2, g)
lum2 = tex @ np.array([0.2126, 0.7152, 0.0722])
chroma = tex.max(axis=2) - tex.min(axis=2)
hot = (lum2 > 190) & (chroma < 22)
scale = np.where(hot, 1 - 0.10 * np.vectorize(lambda L: smooth(190, 242, L))(lum2), 1)
tex = tex * scale[..., None]
tex = np.clip(tex, 0, 255).astype(np.uint8)
Image.fromarray(tex).save(HERE / "atlas-src.png")
print("color graded, atlas-src.png written")

# ───────────────────────── GLB 重打包 ─────────────────────────
buf_png = None
img = Image.fromarray(tex)
import io
for quality in ("png",):
    b = io.BytesIO()
    img.save(b, format="PNG", optimize=True)
    buf_png = b.getvalue()
print(f"texture png {len(buf_png)} bytes at {TEX_N}px")

views = META["bufferViews"]
img_view_idx = META["images"][0]["bufferView"]
img_view = views[img_view_idx]
img_start = img_view.get("byteOffset", 0)
img_end = img_start + img_view["byteLength"]
assert img_end == len(BINBUF), "image bufferView is not last; repack logic needs updating"
new_bin = BINBUF[:img_start] + buf_png
pad = (4 - len(new_bin) % 4) % 4
new_bin_padded = new_bin + b"\x00" * pad
img_view["byteLength"] = len(buf_png)
META["buffers"][0]["byteLength"] = len(new_bin_padded)
META["asset"]["generator"] = "irisgreen tinyfish custom fish builder (photo texture)"

json_bytes = json.dumps(META, separators=(",", ":")).encode("utf8")
json_pad = (4 - len(json_bytes) % 4) % 4
json_bytes += b" " * json_pad
total = 12 + 8 + len(json_bytes) + 8 + len(new_bin_padded)
out = io.BytesIO()
out.write(struct.pack("<III", 0x46546C67, 2, total))
out.write(struct.pack("<II", len(json_bytes), 0x4E4F534A))
out.write(json_bytes)
out.write(struct.pack("<II", len(new_bin_padded), 0x004E4942))
out.write(new_bin_padded)
GLB_PATH.write_bytes(out.getvalue())
print(f"wrote {GLB_PATH.relative_to(ROOT)}  {total} bytes")
print(f"  verts {len(POS)}  tris {len(read_accessor(prim['indices'])) // 3}")
