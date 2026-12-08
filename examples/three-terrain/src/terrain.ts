import * as THREE from 'three';

/** Deterministický value noise (bez náhody při každém načtení – stejný terén po HMR). */
function hash(x: number, y: number, seed: number): number {
  let h = (x * 374761393 + y * 668265263 + seed * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
const smooth = (t: number) => t * t * (3 - 2 * t);

function valueNoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const tx = smooth(x - xi);
  const ty = smooth(y - yi);
  const a = hash(xi, yi, seed);
  const b = hash(xi + 1, yi, seed);
  const c = hash(xi, yi + 1, seed);
  const d = hash(xi + 1, yi + 1, seed);
  return a + (b - a) * tx + (c - a) * ty + (a - b - c + d) * tx * ty;
}

export function fbm(x: number, y: number, seed = 7, octaves = 5): number {
  let amp = 1;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise(x * freq, y * freq, seed + i) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return sum / norm;
}

export interface TerrainOptions {
  size: number;
  segments: number;
  height: number;
  seed?: number;
}

const COLORS: [number, THREE.Color][] = [
  [0.0, new THREE.Color('#2f5d8a')],
  [0.3, new THREE.Color('#c2b280')],
  [0.38, new THREE.Color('#4f8a3c')],
  [0.62, new THREE.Color('#2f5e2a')],
  [0.78, new THREE.Color('#7a6f63')],
  [0.9, new THREE.Color('#f2f4f7')],
];

function colorAt(h: number, out: THREE.Color): THREE.Color {
  for (let i = COLORS.length - 1; i >= 0; i--) {
    if (h >= COLORS[i]![0]) return out.copy(COLORS[i]![1]);
  }
  return out.copy(COLORS[0]![1]);
}

export function createTerrain(o: TerrainOptions): THREE.Mesh {
  const geo = new THREE.PlaneGeometry(o.size, o.size, o.segments, o.segments);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const colors = new Float32Array(pos.count * 3);
  const c = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    // Ostrov: výška klesá ke krajům.
    const edge = 1 - Math.min(1, Math.hypot(x, z) / (o.size * 0.5));
    const n = fbm(x / 40 + 100, z / 40 + 100, o.seed ?? 7) * (0.35 + 0.65 * edge);
    pos.setY(i, Math.max(n, 0.28) * o.height);
    colorAt(n, c);
    colors.set([c.r, c.g, c.b], i * 3);
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.95 });
  return new THREE.Mesh(geo, mat);
}
