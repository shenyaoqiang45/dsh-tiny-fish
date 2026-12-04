// 泳姿对照台：同一条爬地虎、同一台相机，只改 uSwimTime 与 uSwimTailAtMax。
// 上排 = 修复前的旧值（facing -1 → 1，头摆尾不动），下排 = 修复后的引擎值（0，尾摆头稳定）。
// 鱼静止不动，任何像素变化都只能来自顶点行波；俯视是为了让横向行波落在屏幕平面内。
// 上排振幅放大到 3 倍便于看出错误，下排使用清单中的实际振幅。
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { bakeBodyCoords, bodyBounds, normalize, texturedSwimMaterial } from '../../src/fish.js';
import glb from '../../assets-src/models/fish/crawler-goby.glb';

const TILE = 420;
const COLS = 4;
const ROWS = 2;

async function main() {
  const canvas = document.createElement('canvas');
  canvas.width = TILE * COLS;
  canvas.height = TILE * ROWS;
  document.body.append(canvas);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(TILE * COLS, TILE * ROWS, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.85;
  renderer.setScissorTest(true);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x263033);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.add(new THREE.HemisphereLight(0xe1f5f2, 0x726b4b, 0.75));
  const sun = new THREE.DirectionalLight(0xffffff, 0.85);
  sun.position.set(0.2, 0.6, 0.8);
  scene.add(sun);

  const loader = new GLTFLoader();
  const buffer = glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength);
  const gltf = await new Promise((resolve, reject) => loader.parse(buffer, '', resolve, reject));
  const proto = gltf.scene;
  const bounds = bodyBounds(proto);
  bakeBodyCoords(proto, bounds);

  const species = {
    targetLength: 0.055,
    facing: -1,
    textured: true,
    axis: { along: 0, lift: 1, dorsal: 1 },
    motion: { strength: 1 },
  };

  const mesh = proto.getObjectByProperty('isMesh', true);
  const material = texturedSwimMaterial(mesh.material, species, bounds, 0);
  mesh.material = material;
  mesh.frustumCulled = false;
  const { outer } = normalize(proto, species.targetLength, species.facing);
  scene.add(outer);

  const width = species.targetLength * 1.45;
  const camera = new THREE.OrthographicCamera(-width / 2, width / 2, width / 5.2, -width / 5.2, 0.001, 2);
  camera.position.set(0, 0.3, 0);
  camera.up.set(0, 0, -1);
  camera.lookAt(0, 0, 0);

  const phases = [0, 0.29, 0.58, 0.87];
  const uniforms = material.userData.swimUniforms;
  for (let row = 0; row < ROWS; row++) {
    uniforms.uSwimTailAtMax.value = row === 0 ? 1 : 0;
    uniforms.uSwimStrength.value = row === 0 ? 3 : 0.45;
    for (let col = 0; col < COLS; col++) {
      uniforms.uSwimTime.value = phases[col];
      renderer.setViewport(col * TILE, (ROWS - 1 - row) * TILE, TILE, TILE);
      renderer.setScissor(col * TILE, (ROWS - 1 - row) * TILE, TILE, TILE);
      renderer.render(scene, camera);
    }
  }
  window.__ready = true;
}

main().catch(e => { console.error(e); window.__error = String(e?.stack || e); });
