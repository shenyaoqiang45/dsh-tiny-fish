import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { SPACE, Simulation } from '../src/core.js';
import { GobyPilot } from '../src/goby.js';
import { School } from '../src/fish.js';
import { FeedingBehavior, FeedingDirector } from '../src/feeding.js';
import { StartleBehavior } from '../src/startle.js';
import { getScapeCollision, SCAPE_IDS } from '../src/scape-data.js';

function randomSeed(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

test('gobies rest on the substrate and make short collision-free darts in every scape', () => {
  for (const id of SCAPE_IDS) {
    const initial = [];
    for (let index = 0; index < 3; index++) {
      initial.push(new GobyPilot({
        space: SPACE, collision: getScapeCollision(id), bottomOffset: 0.009, index, occupied: initial, random: randomSeed(9),
      }).initial);
    }
    for (let i = 0; i < initial.length; i++) {
      for (let j = 0; j < i; j++) {
        assert.ok(Math.hypot(initial[i].x - initial[j].x, initial[i].z - initial[j].z) > 0.04, `${id}: initial fish should be separated`);
      }
    }
    const pilot = new GobyPilot({ space: SPACE, collision: getScapeCollision(id), bottomOffset: 0.009, index: 1, random: randomSeed(9) });
    let position = pilot.initial;
    let restFrames = 0, darts = 0, previousState = pilot.state;
    for (let frame = 0; frame < 60 * 45; frame++) {
      const previous = position;
      position = pilot.update(1 / 60, position);
      assert.ok(pilot.clear(position), `${id}: position must stay clear of scenery and glass`);
      assert.ok(Math.abs(position.y - pilot.bottomY) < 1e-8);
      assert.ok(Math.hypot(position.x - previous.x, position.z - previous.z) < 0.003);
      if (pilot.state === 'rest') restFrames++;
      if (pilot.state === 'dart' && previousState !== 'dart') darts++;
      previousState = pilot.state;
    }
    assert.ok(restFrames > 60 * 30, `${id}: goby should spend most of its time resting`);
    assert.ok(darts >= 3, `${id}: goby should move between resting spots`);
  }
});

test('interruption returns smoothly from midwater to a clear substrate position', () => {
  const pilot = new GobyPilot({ space: SPACE, collision: [], bottomOffset: 0.009, index: 0, random: randomSeed(2) });
  let position = { x: 0, y: 0.12, z: 0 };
  pilot.suspend();
  for (let frame = 0; frame < 60 * 5; frame++) {
    const previous = position;
    position = pilot.update(1 / 60, position);
    assert.ok(Math.hypot(position.x - previous.x, position.y - previous.y, position.z - previous.z) < 0.003);
  }
  assert.equal(pilot.state, 'rest');
  assert.ok(Math.abs(position.y - pilot.bottomY) < 1e-8);

  position = { x: SPACE.minX + 0.026, y: 0.12, z: 0 };
  pilot.suspend();
  for (let frame = 0; frame < 60 * 5; frame++) {
    const previous = position;
    position = pilot.update(1 / 60, position);
    assert.ok(Math.hypot(position.x - previous.x, position.y - previous.y, position.z - previous.z) < 0.003);
  }
  assert.equal(pilot.state, 'rest');
  assert.ok(pilot.clear(position));
});

test('school prioritizes startle and feeding then resumes bottom behavior', () => {
  const species = { id: 'fish.crawler-goby', rig: 'goby', textured: true, space: SPACE, motion: { strength: 0.85 } };
  const school = new School(new THREE.Group(), species);
  const goby = new GobyPilot({ space: SPACE, collision: [], bottomOffset: 0.009, index: 0, random: randomSeed(3) });
  const position = new THREE.Vector3(goby.initial.x, goby.initial.y, goby.initial.z);
  const root = new THREE.Group();
  root.position.copy(position);
  const fish = {
    root, goby, position, previous: position.clone(), velocity: new THREE.Vector3(),
    feeding: new FeedingBehavior(0, 3), startle: new StartleBehavior(0, 5),
    motionUniforms: [{ uSwimTime: { value: 0 }, uSwimStrength: { value: 0.85 } }],
    phase: 0, speed: 0.42, height: 0.05, lane: 0,
    returnFrom: null, startleReturnTime: null,
  };
  school.fish.push(fish);
  school.ready = true;
  const sim = new Simulation(() => 0.5);
  const director = new FeedingDirector(sim);
  const tap = { point: { x: SPACE.minX, y: 0.12, z: 0 }, normal: { x: -1, y: 0, z: 0 } };
  school.update(1 / 60, director, [tap]);
  assert.equal(fish.startle.state, 'alert');
  assert.equal(fish.goby.state, 'return');
  for (let i = 0; i < 60 * 10; i++) school.update(1 / 60, director, []);
  assert.equal(fish.startle.state, 'calm');
  assert.equal(fish.goby.state, 'rest');
  assert.ok(Math.abs(fish.position.y - goby.bottomY) < 1e-6);
  sim.dropFood({ x: fish.position.x, z: fish.position.z }, 1);
  school.update(1 / 60, director, []);
  assert.equal(fish.feeding.state, 'notice');
  assert.equal(fish.goby.state, 'return');
  fish.feeding.interrupt(director, `${species.id}:0`);
  for (let i = 0; i < 60 * 5; i++) school.update(1 / 60, null, []);
  assert.ok(Math.abs(fish.position.y - goby.bottomY) < 1e-6);
});

test('puffer stays deflated until its body is touched, then inflates and relaxes', () => {
  const species = {
    id: 'fish.pufferfish', rig: 'smooth', textured: true, behavior: 'puffer',
    space: SPACE, targetLength: 0.085, motion: { strength: 0.45 },
  };
  const school = new School(new THREE.Group(), species);
  const at = new THREE.Vector3(0, 0.12, 0);
  const uniforms = { uSwimTime: { value: 0 }, uSwimStrength: { value: 0.45 }, uPuff: { value: 0 } };
  const fish = {
    root: new THREE.Group(), position: at.clone(), previous: at.clone(), velocity: new THREE.Vector3(),
    feeding: new FeedingBehavior(0, 3), startle: new StartleBehavior(0, 5),
    motionUniforms: [uniforms], phase: 0, speed: 0.4, height: 0.11, lane: 0,
    returnFrom: null, startleReturnTime: null,
    puff: 0, puffHold: 0, digPhase: 0, backing: false, seenTouches: new WeakSet(),
  };
  fish.root.position.copy(at);
  school.fish.push(fish);
  school.ready = true;

  // 平时不鼓：无论过多久 puff 都保持 0
  for (let i = 0; i < 60; i++) school.update(1 / 60, null, []);
  assert.equal(fish.puff, 0);
  assert.equal(uniforms.uPuff.value, 0);

  // 触碰身体（tap 点贴近鱼）→ 鼓起
  for (let i = 0; i < 30; i++) {
    const touch = { point: { x: fish.position.x + 0.01, y: fish.position.y, z: fish.position.z }, normal: { x: 0, y: 1, z: 0 } };
    school.update(1 / 60, null, [touch]);
  }
  assert.ok(fish.puff > 0.8, 'puffer should inflate when touched');
  assert.ok(uniforms.uPuff.value > 0.8);

  // 松开后回落
  for (let i = 0; i < 60 * 6; i++) school.update(1 / 60, null, []);
  assert.ok(fish.puff < 0.05, 'puffer should relax after the touch ends');
});

test('mantis shrimp backs away from danger and digs while resting', () => {
  const species = {
    id: 'fish.mantis-shrimp', rig: 'goby', textured: true, behavior: 'mantis',
    space: SPACE, targetLength: 0.09, motion: { strength: 0.35 },
  };
  const school = new School(new THREE.Group(), species);
  const goby = new GobyPilot({ space: SPACE, collision: [], bottomOffset: 0.009, index: 0, random: randomSeed(3) });
  const at = new THREE.Vector3(goby.initial.x, goby.initial.y, goby.initial.z);
  const uniforms = { uSwimTime: { value: 0 }, uSwimStrength: { value: 0.35 }, uPuff: { value: 0 } };
  const fish = {
    root: new THREE.Group(), goby, position: at.clone(), previous: at.clone(), velocity: new THREE.Vector3(),
    feeding: new FeedingBehavior(0, 3), startle: new StartleBehavior(0, 5),
    motionUniforms: [uniforms], phase: 0, speed: 0.35, height: 0.05, lane: 0,
    returnFrom: null, startleReturnTime: null,
    puff: 0, puffHold: 0, digPhase: 0, backing: false,
  };
  fish.root.position.copy(at);
  school.fish.push(fish);
  school.ready = true;

  // 远离它的敲击仍会触发受惊，螳螂虾进入后撤姿态
  const tap = { point: { x: SPACE.minX, y: 0.12, z: 0 }, normal: { x: -1, y: 0, z: 0 } };
  school.update(1 / 60, null, [tap]);
  assert.ok(fish.backing, 'mantis should back away instead of fleeing sideways');
  const headingBefore = fish.heading;
  const posBefore = fish.position.clone();
  for (let i = 0; i < 12; i++) school.update(1 / 60, null, []);
  assert.ok(fish.position.distanceTo(posBefore) > 1e-4, 'backing should move the shrimp');

  // 受惊结束后退出后撤，回到 rest 并推进挖沙相位
  for (let i = 0; i < 60 * 8; i++) school.update(1 / 60, null, []);
  assert.equal(fish.startle.state, 'calm');
  assert.equal(fish.backing, false);
  const phase = fish.digPhase;
  for (let i = 0; i < 60; i++) school.update(1 / 60, null, []);
  assert.ok(fish.digPhase > phase, 'dig phase should advance while resting');
});
