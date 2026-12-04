// 银龙鱼泳姿对照台：同一条鱼、同一台相机，只改 uSwimTime。
// 上排俯视（脊柱弯曲落在屏幕平面内），下排侧视（检查鳍与身体是否保持完整轮廓）。
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { bakeBodyCoords, bodyBounds, normalize, texturedSwimMaterial } from '../../src/fish.js';
import { customSpeciesOf } from '../../src/custom-catalog.js';
import glb from '../../assets-src/models/fish/arowana.glb';
import presets from '../../presets.json';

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

  const species = customSpeciesOf(presets.presets.find(asset => asset.id === 'fish.arowana'));
  const mesh = proto.getObjectByProperty('isMesh', true);
  const material = texturedSwimMaterial(mesh.material, species, bounds, 0);
  mesh.material = material;
  mesh.frustumCulled = false;
  const { outer } = normalize(proto, species.targetLength, species.facing);
  scene.add(outer);

  const width = species.targetLength * 1.4;
  const make = () => new THREE.OrthographicCamera(-width / 2, width / 2, width / 3.2, -width / 3.2, 0.001, 2);
  const top = make();
  top.position.set(0, 0.3, 0);
  top.up.set(0, 0, -1);
  top.lookAt(0, 0, 0);
  const side = make();
  side.position.set(0, 0, 0.3);
  side.lookAt(0, 0, 0);

  const uniforms = material.userData.swimUniforms;
  // 巡航时 glide 鱼的实际摆幅约为清单强度的 0.7 倍；四个相位均分一个摆尾周期
  const rate = uniforms.uSwimRate.value;
  const phases = [0, 0.25, 0.5, 0.75].map(p => p * Math.PI * 2 / rate);
  uniforms.uSwimStrength.value *= species.motion.glide ? 0.7 : 1;
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      uniforms.uSwimTime.value = phases[col];
      renderer.setViewport(col * TILE, (ROWS - 1 - row) * TILE, TILE, TILE);
      renderer.setScissor(col * TILE, (ROWS - 1 - row) * TILE, TILE, TILE);
      renderer.render(scene, row === 0 ? top : side);
    }
  }
  window.__info = {
    facing: species.facing,
    axis: species.axis,
    strength: uniforms.uSwimStrength.value,
    bodyLength: uniforms.uSwimBodyLength.value,
    bodyHeight: uniforms.uSwimBodyHeight.value,
    bodyWidth: uniforms.uSwimBodyWidth.value,
    tailAtMax: uniforms.uSwimTailAtMax.value,
  };
  window.__ready = true;
}

main().catch(e => { console.error(e); window.__error = String(e?.stack || e); });
