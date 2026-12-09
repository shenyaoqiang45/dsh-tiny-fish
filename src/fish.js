import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import {
  bakeSwimAttributes, clownfishMaterial, createSwimState,
  classifyMesh, ClownfishPilot, clownfishHomes,
} from './clownfish.js';
import {
  bakeNeonTetraAttributes, neonTetraMaterial, createNeonTetraState,
} from './neon-tetra.js';
import { constrainToScape } from './scape-data.js';
import { FeedingBehavior } from './feeding.js';
import { StartleBehavior } from './startle.js';
import { GobyPilot } from './goby.js';

/**
 * 入缸管线：GLB -> 重标定 -> 程序化鱼皮 -> 群游行为。
 *
 * 三条设计约束（来自 docs/P2-入缸标准.md）：
 * 1. 单位不可信。Quaternius 带 100× 节点缩放、Google Poly 把厘米当米写，
 *    所以尺寸一律用"渲染后的实测包围盒"反推，不读任何资产元数据。
 * 2. 有动画的两条资产没有 UV，所以表面细节只能在物体空间做三平面投影，
 *    不能走贴图。
 * 3. 蒙皮网格必须用 SkeletonUtils.clone，普通 clone 会让整群鱼共用一套骨骼。
 */

const loader = new GLTFLoader();

/**
 * 身体的包围盒（排除鳍）。
 *
 * 体轴参数化必须只按"身体"归一化：群游鱼的背鳍可能把包围盒顶高近一倍，
 * 混进来以后鱼身永远只占 0~0.68，深色压不到背脊上，整条鱼就洗白了。
 */
export function bodyBounds(root) {
  const box = new THREE.Box3();
  root.updateMatrixWorld(true);
  root.traverse(node => {
    if (!node.isMesh || !node.geometry) return;
    if (/fin|eye/i.test(node.material?.name || '')) return;
    node.geometry.computeBoundingBox();
    box.union(node.geometry.boundingBox);
  });
  return { min: box.min.clone(), size: box.getSize(new THREE.Vector3()) };
}

/** 只量 bind pose。骨骼节点的位移会把包围盒撑出几倍，蒙皮变形不该进尺寸测量。 */
function measure(root, space = 'world', frame = null) {
  const box = new THREE.Box3();
  root.updateMatrixWorld(true);
  // frame 给定时量的是相对该节点的局部空间，避免缸体旋转污染测量结果
  const inverse = space === 'world' && frame
    ? new THREE.Matrix4().copy(frame.matrixWorld).invert() : null;
  root.traverse(node => {
    if (!node.isMesh || !node.geometry) return;
    node.geometry.computeBoundingBox();
    const b = node.geometry.boundingBox.clone();
    // world：带上节点变换（含 100× 缩放），用于反推真实渲染尺寸
    // local：只用几何自身坐标，用于着色器里的体轴参数化
    if (space === 'world') {
      b.applyMatrix4(inverse
        ? new THREE.Matrix4().multiplyMatrices(inverse, node.matrixWorld)
        : node.matrixWorld);
    }
    box.union(b);
  });
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  return { box, size, center };
}

/**
 * 把归一化体坐标烘成顶点属性 aBody（0..1）。
 *
 * 为什么不用 uniform 传包围盒：内置材质上新增的自定义 uniform 在部分渲染路径下
 * 不会被上传，实测 vBody 恒为 1、整条鱼洗白。绑进 attribute 后随几何走，
 * 蒙皮克隆也自动共享，最可靠。
 */
export function bakeBodyCoords(root, bounds) {
  root.traverse(node => {
    if (!node.isMesh || !node.geometry) return;
    const pos = node.geometry.attributes.position;
    const arr = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      arr[i * 3] = (pos.getX(i) - bounds.min.x) / (bounds.size.x || 1e-6);
      arr[i * 3 + 1] = (pos.getY(i) - bounds.min.y) / (bounds.size.y || 1e-6);
      arr[i * 3 + 2] = (pos.getZ(i) - bounds.min.z) / (bounds.size.z || 1e-6);
    }
    node.geometry.setAttribute('aBody', new THREE.BufferAttribute(arr, 3));
    // 鳍片标记随顶点走，省掉一个 uniform，也避免多材质共享 program 时串味
    const isFin = /fin/i.test(node.material?.name || '');
    node.geometry.setAttribute('aRegion', new THREE.BufferAttribute(new Float32Array(pos.count).fill(isFin ? 1 : 0), 1));
  });
}

/* ─────────────────────── 所有鱼共用的脊柱行波 ───────────────────────
 * 旧实现只给同一截面的顶点加同一个侧向位移：整段一起平移，鱼身从吻端到
 * 尾柄永远是一条直线，看起来像根棍子在左右滑。真鱼是「行波沿脊柱传播 +
 * 每个截面按该处切线角旋转」，所以这里统一成：
 *   1) 中线行波 swimOffset(u)，u = 0 头 → 1 尾，头部保留 0.12 基线（真鱼吻端会轻微摆）
 *   2) 用中心差分求切线角，绕背腹轴旋转整个截面，法线同步旋转
 *   3) 尾鳍滞后半拍、胸鳍独立划水
 * 贴图鱼（texturedSwimMaterial）与程序化鱼皮（skinMaterial）共用同一段 GLSL，
 * 保证每条鱼的泳姿模型一致；clownfish / neon-tetra 另有专用 rig，本身已带截面旋转。
 * ──────────────────────────────────────────────────────────────────── */
const SWIM_RATE = 5.4;
const SWIM_UNIFORMS_GLSL = /* glsl */`
uniform float uSwimTime; uniform float uSwimPhase;
uniform int uSwimAlong; uniform int uSwimLift; uniform int uSwimLateral;
uniform float uSwimDorsal; uniform float uSwimBodyLength;
uniform float uSwimBodyHeight; uniform float uSwimBodyWidth;
uniform float uSwimTailAtMax; uniform float uSwimStrength;
uniform float uSwimStiff; uniform float uSwimHead; uniform float uSwimWaveLen;
uniform float uSwimRate; uniform float uSwimRipple;
uniform float uPuff;
float swimAxis(vec3 p, int i) { return i == 0 ? p.x : (i == 1 ? p.y : p.z); }
vec3 swimMask(int i) { return i == 0 ? vec3(1.0, 0.0, 0.0) : (i == 1 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0)); }
// 行波从头向尾传播；二次谐波打散单频正弦的木偶感
float swimWave(float u, float t) {
  return sin(t - u * uSwimWaveLen) + 0.18 * sin(2.0 * t - u * 2.0 * uSwimWaveLen + 0.55);
}
// 头部保留 uSwimHead 基线（默认 0.16）；包络默认用 1.35 次而非平方，让身体中段也明显参与行波，
// 否则只有尾柄在动，前 2/3 身体仍会被读成「一条直线」。刚直体型（龙鱼）调大 uSwimStiff，
// 把弯曲收拢到尾部。
float swimEnvelope(float u) {
  float e = smoothstep(0.0, 0.94, u);
  return uSwimHead + (1.0 - uSwimHead) * pow(e, uSwimStiff);
}
float swimOffset(float u, float t) {
  return swimWave(u, t) * swimEnvelope(u) * uSwimBodyLength * 0.10 * uSwimStrength;
}
`;

/** 在 <beginnormal_vertex> 之后计算行波状态，并让法线跟着截面转。 */
const SWIM_SETUP_GLSL = /* glsl */`
  float swimAlongC = clamp(swimAxis(aBody, uSwimAlong), 0.0, 1.0);
  float swimLiftC = clamp(swimAxis(aBody, uSwimLift), 0.0, 1.0);
  float swimSideC = clamp(swimAxis(aBody, uSwimLateral), 0.0, 1.0);
  float swimDorsal = uSwimDorsal > 0.0 ? swimLiftC : 1.0 - swimLiftC;
  // uSwimTailAtMax 标记「头在体轴最大值端」，取绝对距离后 swimU 恒为 0(头)..1(尾)
  float swimU = abs(uSwimTailAtMax - swimAlongC);
  float swimT = uSwimTime * uSwimRate + uSwimPhase;
  float swimDir = uSwimTailAtMax > 0.5 ? -1.0 : 1.0;
  float swimOff = swimOffset(swimU, swimT);
  float swimDu = 0.025;
  float swimOffA = swimOffset(max(swimU - swimDu, 0.0), swimT);
  float swimOffB = swimOffset(min(swimU + swimDu, 1.0), swimT);
  float swimTheta = atan((swimOffB - swimOffA) * swimDir / max(2.0 * swimDu * uSwimBodyLength, 1e-5));
  swimTheta = clamp(swimTheta, -0.50, 0.50);
  float swimCz = cos(swimTheta), swimSz = sin(swimTheta);
  vec3 swimAlongMask = swimMask(uSwimAlong);
  vec3 swimLatMask = swimMask(uSwimLateral);
  // 用归一化体坐标反推侧向距离，不依赖模型局部原点是否居中
  float swimLatRel = (swimSideC - 0.5) * uSwimBodyWidth;
  float nAlong = swimAxis(objectNormal, uSwimAlong);
  float nLat = swimAxis(objectNormal, uSwimLateral);
  objectNormal += swimAlongMask * (nAlong * (swimCz - 1.0) + nLat * swimSz)
                + swimLatMask * (-nAlong * swimSz + nLat * (swimCz - 1.0));
`;

/** 在 <begin_vertex> 之后施加截面旋转、中线位移与鳍的附加摆动。 */
const SWIM_POSITION_GLSL = /* glsl */`
  transformed += swimAlongMask * (swimLatRel * swimSz)
               + swimLatMask * (swimLatRel * (swimCz - 1.0) + swimOff);
  float swimFin = smoothstep(0.72, 0.98, swimU);
  float swimTailLag = sin(swimT - 3.35) + 0.20 * sin(2.0 * swimT - 5.9);
  transformed += swimLatMask * (swimFin * swimTailLag * uSwimBodyLength * 0.048 * uSwimStrength);
  transformed += swimMask(uSwimLift) * (swimFin * sin(swimT * 1.5 - 1.2) * uSwimBodyHeight * 0.016 * uSwimStrength);
  // 胸鳍窗口落在鳃后约 27% 体长（旧实现用 1-u，误落在身体后段）
  float swimPect = exp(-pow((swimU - 0.27) / 0.125, 2.0))
                 * exp(-pow((swimDorsal - 0.42) / 0.22, 2.0))
                 * smoothstep(0.63, 0.96, abs(swimSideC * 2.0 - 1.0));
  float swimBeat = sin(uSwimTime * 10.8 + uSwimPhase * 1.7) + 0.22 * sin(uSwimTime * 21.6 + 0.8);
  transformed += swimMask(uSwimLift) * (swimPect * swimBeat * uSwimBodyHeight * 0.042 * uSwimStrength);
  transformed += swimLatMask * (swimPect * cos(uSwimTime * 10.8 + uSwimPhase * 1.7) * uSwimBodyLength * 0.014 * uSwimStrength);
  // 臀鳍/背鳍的行波式波动（龙鱼等长鳍鱼）：只作用在鳍的远端边缘，鳍基随身体不动
  float swimRippleMask = (1.0 - smoothstep(0.12, 0.30, swimDorsal)) + smoothstep(0.88, 0.99, swimDorsal);
  swimRippleMask *= smoothstep(0.30, 0.42, swimU) * (1.0 - smoothstep(0.80, 0.90, swimU));
  transformed += swimLatMask * (swimRippleMask * sin(swimT * 1.6 - swimU * 15.0) * uSwimBodyLength * 0.012 * uSwimRipple);
  // 河豚鼓胀：平时 uPuff≈0 保持自然体型；触碰后沿原始法线膨胀，
  // 腹部比背部鼓得更多（更接近真河豚吸气先鼓白腹），刺也随之张开。
  if (uPuff > 0.001) {
    vec3 puffDir = normalize(objectNormal + vec3(1e-5));
    float puffBelly = mix(0.65, 1.15, 1.0 - swimDorsal);
    transformed += puffDir * uPuff * uSwimBodyHeight * 0.42 * puffBelly;
  }
`;

/** 每条鱼一套泳姿 uniform；time / strength 由 School.update 每帧驱动，其余静态。 */
function createSwimUniforms(species, bounds, phase) {
  const { along, lift, dorsal = 1 } = species.axis;
  const lateral = 3 - along - lift;
  const motion = species.motion ?? {};
  const sizeOf = axis => bounds.size[['x', 'y', 'z'][axis]] || 1;
  return {
    uSwimTime: { value: 0 },
    uSwimPhase: { value: phase },
    uSwimAlong: { value: along },
    uSwimLift: { value: lift },
    uSwimLateral: { value: lateral },
    uSwimDorsal: { value: dorsal },
    uSwimBodyLength: { value: sizeOf(along) },
    uSwimBodyHeight: { value: sizeOf(lift) },
    uSwimBodyWidth: { value: sizeOf(lateral) },
    uSwimTailAtMax: { value: (species.facing ?? 1) > 0 ? 1 : 0 },
    uSwimStrength: { value: motion.strength ?? 1 },
    uSwimStiff: { value: motion.stiffness ?? 1.35 },
    uSwimHead: { value: motion.head ?? 0.16 },
    uSwimWaveLen: { value: motion.wavelength ?? 3.8 },
    uSwimRate: { value: motion.rate ?? SWIM_RATE },
    uSwimRipple: { value: motion.ripple ?? 0 },
    uPuff: { value: 0 },
  };
}

/**
 * 程序化鱼皮：四层叠加，注入到标准 PBR 材质里，保留蒙皮、阴影与色调映射。
 *
 * 为什么不用贴图：这批资产要么没 UV（两条带骨骼动画的），要么只有 32px 占位图。
 * 在物体空间做，既不受 UV 缺失限制，也不占包体积。
 *
 * 四层分别解决四个"真鱼感"来源：
 * 反荫蔽（背深腹浅）→ 掠食者从上下看会误判轮廓；鳞片 → 各向异性高光；侧线 → 物种识别；虹彩 → 鳞膜干涉。
 */
export function skinMaterial(params, bounds, region, swimUniforms = null) {
  const isFin = region > 0.5;
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: isFin ? 0.55 : (params.roughness ?? 0.34),
    metalness: params.metalness ?? 0.08,
    // 环境是整张 PMREM，强度 1 会让低模的大平滑面色块被高光糊满
    envMapIntensity: isFin ? 0.5 : (params.envIntensity ?? 0.55),
    // 鱼鳍是半透明的膜：做成实心就成纸片，透明了还得双面才不穿帮
    transparent: isFin,
    opacity: isFin ? 0.72 : 1,
    depthWrite: !isFin,
    side: isFin ? THREE.DoubleSide : THREE.FrontSide,
  });

  const uniforms = {
    uAlong: { value: params.axis.along },
    uLift: { value: params.axis.lift },
    uDorsal: { value: params.axis.dorsal },
    uBack: { value: new THREE.Color(params.back) },
    uBelly: { value: new THREE.Color(params.belly) },
    uAccent: { value: new THREE.Color(params.accent ?? params.belly) },
    uScaleGrid: { value: new THREE.Vector2(params.scaleGrid?.[0] ?? 110, params.scaleGrid?.[1] ?? 34) },
    uScaleStrength: { value: params.scaleStrength ?? 0.28 },
    uLateral: { value: params.lateral ?? 0.55 },
    uIridescence: { value: params.iridescence ?? 0.3 },
    uStripe: { value: params.stripe ?? 0 },
  };

  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    if (swimUniforms) Object.assign(shader.uniforms, swimUniforms);

    let vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
       // aBody 是 bind pose 的体坐标：纹理随骨骼变形而弯曲，正是鱼皮该有的行为
       vBody = aBody;
       vFishRegion = aRegion;
       ${swimUniforms ? SWIM_POSITION_GLSL : ''}`,
    );
    if (swimUniforms) {
      vertexShader = vertexShader.replace(
        '#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>\n${SWIM_SETUP_GLSL}`,
      );
    }
    shader.vertexShader = `
      attribute vec3 aBody; attribute float aRegion;
      varying vec3 vBody; varying float vFishRegion;
      ${swimUniforms ? SWIM_UNIFORMS_GLSL : ''}
    ` + vertexShader;

    shader.fragmentShader = `
      uniform int uAlong; uniform int uLift; uniform float uDorsal;
      uniform vec3 uBack; uniform vec3 uBelly; uniform vec3 uAccent;
      uniform vec2 uScaleGrid; uniform float uScaleStrength;
      uniform float uLateral; uniform float uIridescence; uniform float uStripe;
      varying vec3 vBody; varying float vFishRegion;
      float fishAxis(vec3 p, int i) { return i == 0 ? p.x : (i == 1 ? p.y : p.z); }
    ` + shader.fragmentShader
      .replace('#include <map_fragment>', `#include <map_fragment>
        vec3 fishPos = clamp(vBody, 0.0, 1.0);
        float fishAlong = fishAxis(fishPos, uAlong);
        // 0 = 腹部，1 = 背部；dorsal 为 -1 时翻转，兼容 Z-up / Y-up 两种资产
        float fishLift = uDorsal > 0.0 ? fishAxis(fishPos, uLift) : 1.0 - fishAxis(fishPos, uLift);

        // 1) 反荫蔽：深色压在上 1/3，体侧溶入银白。过渡区偏低会让整条鱼显脏
        float fishShade = smoothstep(0.26, 0.94, fishLift);
        vec3 fishBase = mix(uBelly, uBack, fishShade);

        // 2) 鳞片：沿体轴错位排列的椭圆，中心亮、边缘暗；用逐格噪声打散规则感
        vec2 fishGrid = vec2(fishAlong * uScaleGrid.x, fishLift * uScaleGrid.y);
        fishGrid.y += mod(floor(fishGrid.x), 2.0) * 0.5;
        vec2 fishC = fract(fishGrid) - 0.5;
        float fishD = length(fishC * vec2(1.0, 1.25));
        float fishPlate = 1.0 - smoothstep(0.26, 0.52, fishD);
        float fishRim = smoothstep(0.26, 0.40, fishD) * (1.0 - smoothstep(0.40, 0.52, fishD));
        float fishGrain = fract(sin(dot(floor(fishGrid), vec2(12.9898, 78.233))) * 43758.5453);
        fishBase *= 1.0 - uScaleStrength * (0.6 - fishPlate) - uScaleStrength * 1.1 * fishRim
                  - uScaleStrength * 0.18 * (fishGrain - 0.5);

        // 3) 侧线：体侧纵向亮带，识鱼最强的单一线索
        float fishDelta = (fishLift - 0.56) / 0.045;
        fishBase = mix(fishBase, uAccent, exp(-fishDelta * fishDelta) * uLateral * 0.5);

        // 4) 竖向条纹（金鱼类备用，鱼苗为 0）
        float fishBars = 0.5 + 0.5 * sin(fishAlong * 18.0);
        fishBase *= 1.0 - uStripe * 0.35 * smoothstep(0.55, 1.0, fishBars) * fishShade;

        // 5) 虹彩：掠射角偏冷，模拟鳞膜干涉
        float fishFresnel = pow(1.0 - abs(dot(normalize(vNormal), normalize(vViewPosition))), 3.0);
        fishBase = mix(fishBase, fishBase * vec3(0.82, 1.0, 1.18), fishFresnel * uIridescence);

        // 鳍片半透明，避免整条鱼读成一个实心块
        if (vFishRegion > 0.5) fishBase = mix(fishBase, uAccent * 1.1, 0.45);

        diffuseColor.rgb = fishBase * 0.42;
      `)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        // 鳞片边缘更光滑、腹部更哑，高光才有"鳞"的形状
        roughnessFactor *= 1.0 - 0.35 * fishPlate + 0.2 * (1.0 - fishShade);
      `);
  };
  material.customProgramCacheKey = () => swimUniforms ? 'fish-skin-bend-v4' : 'fish-skin-v1';
  material.userData.swimUniforms = swimUniforms;
  return material;
}

/**
 * 保留 GLB 原始贴图的细节泳姿。用于静态模型，不覆盖 artist 做好的颜色。
 *
 * 顶点变形分成三个频段：身体行波、尾鳍滞后、胸鳍独立划水。三者共用
 * aBody 物体坐标，因此模型重标定后幅度仍按原始体长比例计算。
 */
export function texturedSwimMaterial(source, species, bounds, phase = 0) {
  const material = source.clone();
  material.roughness = Math.max(0.38, source.roughness ?? 0.5);
  material.metalness = 0;
  material.envMapIntensity = 0.48;
  material.side = THREE.DoubleSide;
  const uniforms = createSwimUniforms(species, bounds, phase);
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    const vertexShader = shader.vertexShader
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>\n${SWIM_SETUP_GLSL}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${SWIM_POSITION_GLSL}`);
    shader.vertexShader = `
      attribute vec3 aBody;
      ${SWIM_UNIFORMS_GLSL}
    ` + vertexShader;
    shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', `
      #include <map_fragment>
      // 缸内光量偏高：只压橙色区域，不把白带一起染灰。
      float clownOrange = smoothstep(0.07, 0.30, diffuseColor.r - diffuseColor.g);
      diffuseColor.rgb *= mix(vec3(1.0), vec3(0.86, 0.72, 0.66), clownOrange);
    `);
  };
  material.customProgramCacheKey = () => 'textured-swim-bend-v4';
  material.userData.swimUniforms = uniforms;
  return material;
}

/** 把模型摆正：最长轴 -> +X（头朝前），几何中心归原点，体长 = targetLength */
export function normalize(root, targetLength, facing) {
  const outer = new THREE.Group();
  const orient = new THREE.Group();
  orient.add(root);
  outer.add(orient);

  const world = measure(root, 'world');
  const longest = world.size.x >= world.size.y && world.size.x >= world.size.z ? 'x'
    : world.size.y >= world.size.z ? 'y' : 'z';

  // 把体长轴转到 +X。Armature 通常带 -90°X（Z-up 转 Y-up），所以这里按实测最长轴转
  if (longest === 'y') orient.rotation.z = -Math.PI / 2;
  else if (longest === 'z') orient.rotation.y = Math.PI / 2;
  // facing === -1 表示头朝体长轴负端，需要 180° 掉头
  if (facing < 0) orient.rotation.y += Math.PI;

  const scale = targetLength / (world.size[longest] || 1);
  orient.scale.setScalar(scale);

  // 重新量一次再居中：旋转与缩放之后才是最终姿态
  outer.updateMatrixWorld(true);
  const fitted = measure(outer, 'world', outer);
  orient.position.sub(fitted.center);

  return { outer, orient, length: targetLength, box: fitted };
}

/**
 * 一群鱼。行为刻意做得很轻：共享一条解析路径（几个正弦叠加），每条鱼在
 * 路径周围带固定偏移与相位，从而"看起来像一群"而不引入 boids 的全部复杂度。
 */
export class School {
  constructor(tank, species, options = {}) {
    this.tank = tank;
    this.species = species;
    this.fish = [];
    this.time = 0;
    this.ready = false;
    this.seedParts = options.seed ?? 0.37;
    this.loadCount = species.count ?? 1;
    this.collision = options.collision ?? [];
    this.feedingIndexOffset = options.feedingIndexOffset ?? 0;
    this.textures = [];
  }

  async load(source) {
    // 打包后 glb 是内联的 Uint8Array（esbuild binary loader）；开发态也接受 URL
    const gltf = await new Promise((resolve, reject) => {
      if (typeof source === 'string') {
        loader.load(source, resolve, undefined, reject);
        return;
      }
      const buffer = source instanceof Uint8Array
        ? source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength)
        : source;
      loader.parse(buffer, '', resolve, reject);
    });
    const proto = gltf.scene;
    const isClown = this.species.rig === 'clownfish';
    const isNeon = this.species.rig === 'neon-tetra';
    const bounds = bodyBounds(proto);
    const skinParams = { ...this.species.skin, axis: this.species.axis };
    let neonRig = null;
    if (isClown) {
      bakeSwimAttributes(proto);
    } else if (isNeon) {
      neonRig = bakeNeonTetraAttributes(proto);
    } else {
      bakeBodyCoords(proto, bounds);
    }
    const homes = isClown ? clownfishHomes(this.species) : [];

    for (let i = 0; i < this.loadCount; i++) {
      const phase = (i / this.loadCount) * Math.PI * 2 + this.seedParts;
      const instance = this.loadCount > 1 ? cloneSkinned(proto) : proto;
      const { outer } = normalize(instance, this.species.targetLength, this.species.facing ?? 1);
      const goby = this.species.rig === 'goby' ? new GobyPilot({
        space: this.species.space, collision: this.collision,
        bottomOffset: Math.max(0, -measure(outer, 'world', outer).box.min.y), index: i,
        occupied: this.fish.map(fish => fish.position),
      }) : null;

      // 普通鱼使用程序化鱼皮；带高质量贴图的素材保留原色，仅叠加顶点泳姿。
      const motionUniforms = [];
      let state = null;
      let pilot = null;
      if (isClown) {
        state = createSwimState(phase);
        instance.traverse(node => {
          if (!node.isMesh) return;
          const region = classifyMesh(node);
          node.material = clownfishMaterial(node.material, region, state, {
            densePhotoMesh: node.userData.densePhotoMesh,
          });
          node.castShadow = true;
          node.frustumCulled = false;
        });
        pilot = new ClownfishPilot(this.species, i, homes[i % homes.length], 11 + i * 37 + this.seedParts * 100);
        pilot.position.copy(homes[i % homes.length]);
        // 首帧就落到领地，避免从缸心"闪现"过去
        pilot.applyTo(outer, state);
      } else if (isNeon) {
        state = createNeonTetraState(phase);
        instance.traverse(node => {
          if (!node.isMesh) return;
          node.material = neonTetraMaterial(node.material, state, neonRig);
          node.castShadow = true;
          node.frustumCulled = false;
        });
      } else {
        instance.traverse(node => {
          if (!node.isMesh) return;
          const isFin = /fin|tail_?fin|dorsal/i.test(node.material?.name || '');
          if (this.species.textured) {
            node.material = texturedSwimMaterial(node.material, this.species, bounds, phase);
            motionUniforms.push(node.material.userData.swimUniforms);
          } else {
            // 程序化鱼皮过去完全没有顶点变形，是「直棍」最明显的一条路径；
            // 现在与贴图鱼共用同一套脊柱行波 uniform。
            const swimUniforms = createSwimUniforms(this.species, bounds, phase);
            node.material = skinMaterial(
              skinParams, { min: bounds.min.clone(), size: bounds.size.clone() }, isFin ? 1 : 0, swimUniforms,
            );
            motionUniforms.push(swimUniforms);
          }
          node.castShadow = true;
          node.frustumCulled = false; // 蒙皮/顶点后包围盒会失准，避免离屏被裁掉
        });
      }

      const mixer = new THREE.AnimationMixer(instance);
      let action = null;
      if (!isClown && !isNeon && gltf.animations.length) {
        // 优先挑巡游循环，其次取第一条
        const clip = gltf.animations.find(c => /swim|normal|idle/i.test(c.name)) || gltf.animations[0];
        action = mixer.clipAction(clip);
        action.play();
        action.time = (i / this.loadCount) * clip.duration;
      }

      this.tank.add(outer);
      const initial = goby ? new THREE.Vector3(goby.initial.x, goby.initial.y, goby.initial.z) : this.pathAt(phase);
      if (goby) outer.position.copy(initial);
      this.fish.push({
        root: outer,
        mixer,
        action,
        motionUniforms,
        state,
        pilot,
        goby,
        phase,
        lane: (i % 2 === 0 ? 1 : -1) * (0.012 + (i % 3) * 0.009),
        // 物种可有各自的泳层与巡航速度，仍保留个体间的小差异
        height: (this.species.heightBase ?? 0.12) + (i % 3) * (this.species.heightStep ?? 0.028),
        speed: (this.species.cruise ?? 0.9) + (i % 4) * 0.06,
        position: initial.clone(),
        previous: initial.clone(),
        velocity: new THREE.Vector3(),
        returnFrom: null,
        startleReturnTime: null,
        // 专属行为状态：puff 为河豚鼓胀度(0..1)，puffHold 为触碰后保持的秒数；
        // digPhase / backing 用于螳螂虾挖沙与受惊后撤。
        puff: 0,
        puffHold: 0,
        seenTouches: new WeakSet(),
        digPhase: (i * 0.61 + this.seedParts * 3) % (Math.PI * 2),
        backing: false,
        swimClock: 0,
        feeding: new FeedingBehavior(this.feedingIndexOffset + i, 101 + i * 53 + this.seedParts * 100),
        startle: new StartleBehavior(this.feedingIndexOffset + i, 307 + i * 71 + this.seedParts * 100),
        heading: null,
        facing: null,
      });
    }
    this.ready = true;
    return this;
  }

  /** 解析路径：绕缸心的椭圆 + 三个不同周期的正弦抬升，避免"绕圈机器人"感 */
  pathAt(t) {
    const rx = 0.118, rz = 0.062;
    const a = t * 0.17;
    return new THREE.Vector3(
      Math.cos(a) * rx * (0.92 + 0.08 * Math.sin(t * 0.31)),
      Math.sin(t * 0.43 + 1.1) * 0.030 + Math.sin(t * 1.27) * 0.008,
      Math.sin(a * 1.13) * rz * (0.9 + 0.1 * Math.cos(t * 0.27)),
    );
  }

  update(dt, director = null, taps = []) {
    if (!this.ready) return;
    if (this.species.rig === 'clownfish') {
      this.time += dt;
      const pilots = this.fish.map(f => f.pilot);
      for (let i = 0; i < this.fish.length; i++) {
        const f = this.fish[i];
        const key = `${this.species.id}:${i}`;
        const startle = f.startle.update(dt, { position: f.pilot.position, taps, space: this.species.space });
        if (startle.justTriggered) {
          f.feeding.interrupt(director, key);
          f.pilot.enter('dart');
        }
        const wasActive = f.feeding.active;
        const behavior = !startle.active && director ? f.feeding.update(dt, {
          key, position: f.pilot.position, director,
          space: this.species.space, eatRadius: 0.029, approachRadius: 0.024,
        }) : null;
        if (!startle.active && wasActive && !f.feeding.active) f.pilot.enter('hover');
        f.pilot.update(dt, this.time, pilots, behavior, startle);
        f.pilot.position.copy(constrainToScape(f.pilot.position, this.collision, 0.009));
        f.pilot.applyTo(f.root, f.state);
      }
      return;
    }
    const isNeon = this.species.rig === 'neon-tetra';
    const isGoby = this.species.rig === 'goby';
    const { minX, maxX, minZ, maxZ, floorY, waterY } = this.species.space;
    // 约半个体长，避免鱼头探出玻璃；大鱼按体长放大
    const margin = Math.max(0.026, (this.species.targetLength ?? 0) * 0.45);

    for (let i = 0; i < this.fish.length; i++) {
      const f = this.fish[i];
      f.previous.copy(f.position);
      const t = this.time * f.speed + f.phase;
      const path = this.pathAt(t);
      // 个体偏移：同一群鱼里的横向分层与垂直分层
      const sway = Math.sin(this.time * 1.7 + f.phase) * 0.006;
      path.x = THREE.MathUtils.clamp(path.x + sway, minX + margin, maxX - margin);
      path.y = THREE.MathUtils.clamp(path.y + f.height, floorY + 0.022, waterY - 0.018);
      path.z = THREE.MathUtils.clamp(path.z + f.lane, minZ + margin, maxZ - margin);
      path.copy(constrainToScape(path, this.collision, 0.007));

      const key = `${this.species.id}:${i}`;
      const behaviorId = this.species.behavior ?? '';
      // 专属行为才做触碰判定：tap 是玻璃上的点，鱼贴近该点时算被触碰。
      // 垂直方向加权，避免隔着一层水的鱼也被误判为摸到。
      let touched = false;
      if (behaviorId === 'puffer' && Array.isArray(taps) && taps.length) {
        if (!f.seenTouches) f.seenTouches = new WeakSet();
        const touchRadius = (this.species.targetLength ?? 0.06) * 1.15 + 0.018;
        for (const tap of taps) {
          if (!tap?.point || f.seenTouches.has(tap)) continue;
          f.seenTouches.add(tap);
          const d = Math.hypot(
            f.position.x - tap.point.x,
            (f.position.y - tap.point.y) * 0.65,
            f.position.z - tap.point.z,
          );
          if (d <= touchRadius) { touched = true; break; }
        }
      }
      const wasStartled = f.startle.active;
      const startle = f.startle.update(dt, { position: f.position, taps, space: this.species.space });
      if (startle.justTriggered) {
        f.feeding.interrupt(director, key);
        f.returnFrom = null;
        f.startleReturnTime = null;
      }
      if (wasStartled && !startle.active) {
        f.returnFrom = f.position.clone();
        f.startleReturnTime = 0;
      }
      const behavior = !startle.active && director ? f.feeding.update(dt, {
        key, position: f.position, director,
        space: this.species.space, eatRadius: 0.021, approachRadius: 0.014,
      }) : null;
      const returning = behavior?.state === 'scatter'
        && behavior.stateTime >= behavior.scatterDuration - 1.15 && !isGoby;
      if (isGoby && (startle.active || behavior?.active)) f.goby.suspend();

      if (startle.active) {
        f.returnFrom = null;
        f.startleReturnTime = null;
        // 螳螂虾不横冲乱窜：受惊时沿背腹方向的体轴直线后退（保留朝向），
        // 像真虾用腹节弹跳倒退。其余鱼维持原有受惊方向。
        f.backing = behaviorId === 'mantis';
        const desired = new THREE.Vector3();
        if (f.backing) {
          // forward = (cos h, 0, -sin h)，后退 = -forward。
          // 先让鱼头转向"背离敲击点"，再沿体轴后退——这就是受惊后撤而非逃窜。
          const h = f.heading ?? 0;
          const fx = Math.cos(h), fz = -Math.sin(h);
          let awayX = fx, awayZ = fz;
          if (startle.source) {
            awayX = f.position.x - startle.source.x;
            awayZ = f.position.z - startle.source.z;
            const len = Math.hypot(awayX, awayZ) || 1;
            awayX /= len; awayZ /= len;
            // 朝向平滑转向危险的反方向；后退位移始终沿当前体轴
            const wantHeading = Math.atan2(-awayZ, awayX);
            let diff = wantHeading - h;
            diff = Math.atan2(Math.sin(diff), Math.cos(diff));
            f.heading = h + THREE.MathUtils.clamp(diff, -dt * 6, dt * 6);
          }
          const back = f.heading;
          const speed = startle.state === 'flee' ? 0.15 + startle.intensity * 0.07 : 0.05;
          desired.set(-Math.cos(back) * speed, 0, Math.sin(back) * speed);
        } else if (startle.target && startle.state !== 'alert') {
          desired.set(startle.target.x - f.position.x, startle.target.y - f.position.y, startle.target.z - f.position.z);
          const targetDistance = desired.length();
          if (targetDistance > 1e-6) {
            desired.divideScalar(targetDistance);
            const speed = startle.state === 'flee' ? 0.19 + startle.intensity * 0.075 : 0.055;
            const brake = THREE.MathUtils.clamp(targetDistance / 0.04, startle.state === 'flee' ? 0.45 : 0.18, 1);
            desired.multiplyScalar(speed * brake);
          }
        }
        if (startle.state === 'flee') {
          desired.x += Math.sin(this.time * 15 + f.phase) * 0.009;
          desired.z += Math.cos(this.time * 13 + f.phase) * 0.009;
        }
        for (const other of this.fish) {
          if (other === f) continue;
          const away = f.position.clone().sub(other.position);
          const d = away.length();
          if (d > 1e-5 && d < 0.055) desired.addScaledVector(away.divideScalar(d), 0.038 * (1 - d / 0.055));
        }
        const response = startle.state === 'alert' ? 11 : startle.state === 'flee' ? 10 : 3.8;
        f.velocity.lerp(desired, Math.min(1, dt * response));
        f.position.addScaledVector(f.velocity, dt);
        f.position.x = THREE.MathUtils.clamp(f.position.x, minX + margin, maxX - margin);
        f.position.y = THREE.MathUtils.clamp(f.position.y, isGoby ? f.goby.bottomY : floorY + 0.022, waterY - 0.016);
        f.position.z = THREE.MathUtils.clamp(f.position.z, minZ + margin, maxZ - margin);
        f.position.copy(constrainToScape(f.position, this.collision, 0.007));
        if (isGoby && f.position.y < f.goby.bottomY) f.position.copy(f.previous);
      } else if (returning) {
        // 散开的最后一秒融回解析群游路径，避免食物吃完后位置瞬移。
        if (!f.returnFrom) f.returnFrom = f.position.clone();
        const progress = THREE.MathUtils.clamp((behavior.stateTime - (behavior.scatterDuration - 1.15)) / 1.15, 0, 1);
        const eased = progress * progress * (3 - 2 * progress);
        f.position.copy(f.returnFrom).lerp(path, eased);
        f.position.copy(constrainToScape(f.position, this.collision, 0.007));
        f.velocity.copy(f.position).sub(f.previous).divideScalar(Math.max(dt, 1e-4));
      } else if (behavior?.active) {
        f.returnFrom = null;
        f.startleReturnTime = null;
        const desired = new THREE.Vector3();
        const target = behavior.target;
        const targetDistance = target ? Math.hypot(target.x - f.position.x, target.y - f.position.y, target.z - f.position.z) : 0;
        if (target && targetDistance > 1e-6) {
          desired.set(target.x - f.position.x, target.y - f.position.y, target.z - f.position.z).normalize();
          const maxSpeed = behavior.state === 'notice' ? 0.008
            : behavior.state === 'gather' ? 0.108 + f.speed * 0.014
              : behavior.state === 'compete' ? 0.083 + f.speed * 0.009 : 0.062;
          const brake = THREE.MathUtils.clamp(targetDistance / (behavior.state === 'compete' ? 0.022 : 0.05),
            behavior.state === 'compete' ? 0.32 : 0.16, 1);
          desired.multiplyScalar(maxSpeed * brake);
        }
        if (behavior.state === 'compete') {
          // 小幅侧向修正制造探头、错身与再冲刺，而不是钉在颗粒上抖动。
          desired.x += Math.sin(this.time * 7.2 + f.phase) * 0.0045;
          desired.z += Math.cos(this.time * 6.4 + f.phase) * 0.0045;
        }
        for (const other of this.fish) {
          if (other === f) continue;
          const away = f.position.clone().sub(other.position);
          const d = away.length();
          if (d > 1e-5 && d < 0.044) desired.addScaledVector(away.divideScalar(d), 0.022 * (1 - d / 0.044));
        }
        f.velocity.lerp(desired, Math.min(1, dt * (behavior.state === 'notice' ? 3.2 : 5.4)));
        f.position.addScaledVector(f.velocity, dt);
        f.position.x = THREE.MathUtils.clamp(f.position.x, minX + margin, maxX - margin);
        f.position.y = THREE.MathUtils.clamp(f.position.y, isGoby ? f.goby.bottomY : floorY + 0.022, waterY - 0.016);
        f.position.z = THREE.MathUtils.clamp(f.position.z, minZ + margin, maxZ - margin);
        f.position.copy(constrainToScape(f.position, this.collision, 0.007));
        if (isGoby && f.position.y < f.goby.bottomY) f.position.copy(f.previous);
      } else if (!isGoby && f.startleReturnTime !== null && f.returnFrom) {
        f.startleReturnTime += dt;
        const progress = THREE.MathUtils.clamp(f.startleReturnTime / 1.05, 0, 1);
        const eased = progress * progress * (3 - 2 * progress);
        f.position.copy(f.returnFrom).lerp(path, eased);
        f.position.copy(constrainToScape(f.position, this.collision, 0.007));
        f.velocity.copy(f.position).sub(f.previous).divideScalar(Math.max(dt, 1e-4));
        if (progress >= 1) { f.returnFrom = null; f.startleReturnTime = null; }
      } else {
        f.returnFrom = null;
        f.startleReturnTime = null;
        f.position.copy(isGoby ? f.goby.update(dt, f.position) : path);
        f.velocity.copy(f.position).sub(f.previous).divideScalar(Math.max(dt, 1e-4));
      }

      const activity = THREE.MathUtils.clamp(f.velocity.length() / 0.12, 0, 1);
      // glide 鱼：摆频与摆幅跟随实际游速，慢游时轻摆、冲刺时加快，避免原地“蹬自行车”
      const motion = this.species.motion ?? {};
      const glide = motion.glide === true && !isGoby;
      if (glide) f.swimClock += dt * f.speed * (0.7 + 0.9 * activity);
      const swimTime = glide ? f.swimClock : this.time * f.speed;

      // 朝向由真实位移决定；发现阶段几乎悬停时也会先转向食物。
      const dir = f.position.clone().sub(f.previous);
      if (dir.lengthSq() < 1e-10 && behavior?.target && behavior.state === 'notice') {
        dir.set(behavior.target.x - f.position.x, behavior.target.y - f.position.y, behavior.target.z - f.position.z);
      }
      if (!isGoby) {
        // 低通滤波位移方向：贴壁夹取与慢速时逐帧方向会抖，直接取会让鱼头来回甩
        if (!f.facing) f.facing = dir.clone();
        else f.facing.lerp(dir, Math.min(1, dt * (startle.active ? 12 : 4)));
        dir.copy(f.facing);
      }
      if (dir.lengthSq() > 1e-10) {
        const targetYaw = Math.atan2(-dir.z, dir.x);
        const pitch = Math.asin(THREE.MathUtils.clamp(dir.y / dir.length(), -0.6, 0.6));
        // 限制转身角速度：位移方向突变（路径折返、进食/受惊切换）时鱼头缓缓转过去，
        // 而不是一帧甩过去；受惊时放宽，保留逃窜的爆发感。
        if (f.backing) {
          // 后撤时朝向由后撤分支独立控制，不让位移方向把鱼头转回去
        } else if (f.heading === null || isGoby) {
          f.heading = targetYaw;
        } else {
          const turnRate = startle.active ? 9 : behavior?.active ? 4.2 : 1.9;
          let diff = targetYaw - f.heading;
          diff = Math.atan2(Math.sin(diff), Math.cos(diff));
          const maxTurn = turnRate * dt;
          f.heading += THREE.MathUtils.clamp(diff * Math.min(1, dt * 5), -maxTurn, maxTurn);
        }
        const yaw = f.heading;
        // 摆头与尾拍同频：真鱼吻端会随脊柱行波轻微反摆，不是刚体直推。
        // 所有鱼（含非贴图鱼皮）都参与，clownfish 由自己的 pilot 单独驱动。
        const beat = swimTime * (motion.rate ?? SWIM_RATE) + f.phase;
        const headSway = glide ? 0.5 : 1;
        f.root.rotation.set(
          Math.sin(beat) * 0.014 * headSway,
          yaw + Math.sin(beat) * 0.042 * headSway,
          pitch * 0.32 + Math.sin(this.time * 0.67 + f.phase * 1.3) * 0.018,
        );
      } else if (isGoby && f.goby.state === 'rest') {
        f.root.rotation.x *= Math.max(0, 1 - dt * 5);
        f.root.rotation.z *= Math.max(0, 1 - dt * 5);
      }
      f.root.position.copy(f.position);
      if (isNeon && f.state) {
        f.swimClock += dt * (5.6 + f.speed * 1.1 + activity * 4.2);
        f.state.time.value = f.swimClock;
        f.state.row.value += dt * (10.2 + f.speed * 1.4 + activity * 3.2);
        const ampTarget = startle.state === 'flee' ? 0.92
          : behavior?.state === 'compete' ? 0.68 : 0.48 + activity * 0.15;
        f.state.amp.value += (ampTarget + 0.04 * Math.sin(this.time * 0.6 + f.phase) - f.state.amp.value) * Math.min(1, dt * 5);
      }
      // 河豚：触碰后鼓起并保持 puffHold 秒，随后平滑回落；平时恒为 0（不鼓）。
      if (behaviorId === 'puffer') {
        if (touched) f.puffHold = 2.6;
        f.puffHold = Math.max(0, f.puffHold - dt);
        const puffTarget = f.puffHold > 0 ? 1 : 0;
        f.puff += (puffTarget - f.puff) * Math.min(1, dt * (puffTarget > f.puff ? 6 : 2.2));
      } else {
        f.puff = 0;
      }

      // 螳螂虾挖沙：底栖 rest 阶段周期性埋头拱沙——身体微沉、尾部快速小幅摆动。
      // 用相位窗（占空比 ~18%）触发，避免整段 rest 都像在地震。
      let digging = false;
      if (behaviorId === 'mantis' && isGoby && f.goby.state === 'rest' && !startle.active && !behavior?.active) {
        f.digPhase += dt * 1.15;
        const cycle = f.digPhase % (Math.PI * 2);
        digging = cycle < 1.15;
        if (digging) {
          const envelope = Math.sin((cycle / 1.15) * Math.PI);
          f.position.y = Math.max(f.goby.bottomY - 0.0022, f.position.y - dt * 0.004 * envelope);
          f.root.rotation.x += 0.16 * envelope;
          f.root.position.y = f.position.y;
        }
      } else {
        if (behaviorId === 'mantis') f.digPhase += dt * 0.35;
        digging = false;
      }
      f.digging = digging;

      for (const uniforms of f.motionUniforms) {
        uniforms.uSwimTime.value = swimTime;
        if (uniforms.uPuff) uniforms.uPuff.value = f.puff;
        const base = motion.strength ?? 1;
        if (isGoby) {
          let strength = !startle.active && !behavior?.active && f.goby.state === 'rest' ? base * 0.08 : base;
          if (digging) strength = base * 0.55;
          if (f.backing) strength = base * 0.9;
          uniforms.uSwimStrength.value += (strength - uniforms.uSwimStrength.value) * Math.min(1, dt * 5);
        } else if (glide) {
          const strength = base * (0.65 + 0.6 * activity);
          uniforms.uSwimStrength.value += (strength - uniforms.uSwimStrength.value) * Math.min(1, dt * 3);
        }
      }
      // 受惊结束即退出后撤姿态
      if (!startle.active) f.backing = false;
      f.mixer?.update(dt);
    }
    this.time += dt;
  }

  dispose() {
    for (const f of this.fish) {
      f.mixer?.stopAllAction();
      f.startle.dispose();
      this.tank.remove(f.root);
      f.root.traverse(node => {
        if (!node.isMesh) return;
        node.geometry?.dispose();
        node.material?.dispose();
      });
    }
    for (const texture of this.textures) texture.dispose();
    this.textures.length = 0;
    this.fish.length = 0;
  }
}
