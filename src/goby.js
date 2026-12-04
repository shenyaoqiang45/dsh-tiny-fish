import { constrainToScape } from './scape-data.js';

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const mix = (a, b, t) => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
  z: a.z + (b.z - a.z) * t,
});

export class GobyPilot {
  constructor({ space, collision, bottomOffset, index, occupied = [], random = Math.random }) {
    this.space = space;
    this.collision = collision;
    this.bottomY = space.floorY + bottomOffset + 0.001;
    this.margin = 0.03;
    this.random = random;
    this.state = 'rest';
    this.elapsed = 0;
    this.duration = 3.5 + random() * 3;
    this.start = null;
    this.target = null;
    this.initial = this.findInitial(index, occupied);
  }

  clear(point) {
    const { minX, maxX, minZ, maxZ, waterY } = this.space;
    if (point.x < minX + this.margin || point.x > maxX - this.margin ||
        point.z < minZ + this.margin || point.z > maxZ - this.margin ||
        point.y < this.bottomY - 1e-6 || point.y > waterY - 0.018) return false;
    return distance(point, constrainToScape(point, this.collision, 0.01)) < 1e-6;
  }

  clearPath(start, end) {
    const steps = Math.max(1, Math.ceil(distance(start, end) / 0.003));
    let entered = this.clear(start);
    for (let i = 1; i <= steps; i++) {
      const clear = this.clear(mix(start, end, i / steps));
      if (entered && !clear) return false;
      if (clear) entered = true;
    }
    return entered;
  }

  findInitial(index, occupied) {
    const { minX, maxX, minZ, maxZ } = this.space;
    const cols = 11, rows = 7;
    for (let i = 0; i < cols * rows; i++) {
      const cell = ((5 + Math.floor(i / cols)) % rows) * cols + (2 + index * 3 + i % cols) % cols;
      const point = {
        x: minX + this.margin + (maxX - minX - 2 * this.margin) * (cell % cols) / (cols - 1),
        y: this.bottomY,
        z: minZ + this.margin + (maxZ - minZ - 2 * this.margin) * Math.floor(cell / cols) / (rows - 1),
      };
      if (this.clear(point) && occupied.every(other => Math.hypot(point.x - other.x, point.z - other.z) >= 0.04)) return point;
    }
    throw new Error('No clear substrate position for goby');
  }

  findTarget(position, returning) {
    const { minX, maxX, minZ, maxZ } = this.space;
    for (let i = 0; i < 80; i++) {
      const angle = this.random() * Math.PI * 2;
      const radius = returning && i === 0 ? 0
        : returning ? 0.025 + this.random() * 0.12 : 0.025 + this.random() * 0.045;
      const target = {
        x: clamp(position.x + Math.cos(angle) * radius, minX + this.margin, maxX - this.margin),
        y: this.bottomY,
        z: clamp(position.z + Math.sin(angle) * radius, minZ + this.margin, maxZ - this.margin),
      };
      if ((!returning && distance(position, target) < 0.02) || !this.clearPath(position, target)) continue;
      return target;
    }
    return null;
  }

  suspend() {
    this.state = 'return';
    this.start = null;
    this.target = null;
  }

  update(dt, position) {
    if (this.state === 'rest') {
      this.elapsed += dt;
      if (this.elapsed < this.duration) return position;
      this.target = this.findTarget(position, false);
      if (!this.target) {
        this.elapsed = 0;
        this.duration = 1;
        return position;
      }
      this.state = 'dart';
      this.start = { ...position };
      this.elapsed = 0;
      this.duration = 0.55 + this.random() * 0.4;
    } else if (this.state === 'return' && !this.target) {
      this.target = this.findTarget(position, true);
      if (!this.target) return position;
      this.start = { ...position };
      this.elapsed = 0;
      this.duration = Math.max(0.7, distance(this.start, this.target) / 0.06);
    }

    this.elapsed += dt;
    const t = clamp(this.elapsed / this.duration, 0, 1);
    const point = mix(this.start, this.target, t * t * (3 - 2 * t));
    if (t === 1) {
      this.state = 'rest';
      this.elapsed = 0;
      this.duration = 3.5 + this.random() * 3;
      this.start = null;
      this.target = null;
    }
    return point;
  }
}
