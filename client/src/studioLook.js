// Rendering look for the studio car. Everything is generated in code: no extra downloads.
import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';

/* ---------- 1. Procedural noise ---------- */

const fade = (t) => t * t * (3 - 2 * t);
const hash = (x, y, seed) => {
  const n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453;
  return n - Math.floor(n);
};

// Tileable fractal value noise in 0..1. u and v are in 0..1.
export function fbm(u, v, cells, octaves, seed = 0) {
  let sum = 0;
  let weight = 0;
  let amplitude = 1;
  for (let octave = 0; octave < octaves; octave++) {
    const size = cells * 2 ** octave;
    const x = u * size;
    const y = v * size;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const tx = fade(x - x0);
    const ty = fade(y - y0);
    const at = (i, j) => hash(((i % size) + size) % size, ((j % size) + size) % size, seed + octave);
    const low = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * tx;
    const high = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * tx;
    sum += (low + (high - low) * ty) * amplitude;
    weight += amplitude;
    amplitude *= .5;
  }
  return sum / weight;
}

function dataTexture(size, pixel) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) data.set(pixel(x / size, y / size), (y * size + x) * 4);
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

/* ---------- 2 and 3. Normal and roughness maps ---------- */

function normalMap(cells, octaves, strength, seed) {
  const size = 256;
  const step = 1 / size;
  const height = (u, v) => fbm(u, v, cells, octaves, seed);
  return dataTexture(size, (u, v) => {
    const normal = new THREE.Vector3(
      (height(u - step, v) - height(u + step, v)) * strength,
      (height(u, v - step) - height(u, v + step)) * strength,
      1,
    ).normalize();
    return [normal.x * 127.5 + 127.5, normal.y * 127.5 + 127.5, normal.z * 127.5 + 127.5, 255];
  });
}

export function createSurfaceMaps() {
  return {
    flake: normalMap(64, 2, 1.6, 3), // metallic flecks under the lacquer
    peel: normalMap(12, 3, 2.2, 9), // faint "orange peel" in the lacquer itself
    grain: normalMap(24, 4, 3.2, 17), // rubber, trim, leather
    // Green channel drives roughness: broad smudges plus fine wear.
    rough: dataTexture(256, (u, v) => {
      const value = 150 + (fbm(u, v, 6, 5, 23) - .5) * 190;
      return [value, value, value, 255];
    }),
  };
}

/* ---------- 8. Subsurface scattering + triplanar map hookup ---------- */

// The model has no usable UVs, so maps are projected from three axes in object space.
function patchMaterial(material, maps, options) {
  const { normal, normalStrength, scale, roughAmount, scatter, coat } = options;
  material.customProgramCacheKey = () => 'carvexo-' + (scatter ? 'sss' : 'base') + (coat ? '-coat' : '');
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      detailNormal: { value: normal },
      detailRough: { value: maps.rough },
      detailPeel: { value: maps.peel },
      detailScale: { value: scale },
      detailStrength: { value: normalStrength },
      roughAmount: { value: roughAmount },
      scatterColour: { value: new THREE.Color(scatter?.colour ?? 0x000000) },
      scatterPower: { value: scatter?.power ?? 0 },
    });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vDetailPosition;
        varying vec3 vDetailNormal;
        varying vec3 vAxisX;
        varying vec3 vAxisY;
        varying vec3 vAxisZ;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 meshScale = vec3(length(modelMatrix[0].xyz), length(modelMatrix[1].xyz), length(modelMatrix[2].xyz));
        vDetailPosition = position * meshScale;
        vDetailNormal = normal;
        vAxisX = normalize(normalMatrix * vec3(1.0, 0.0, 0.0));
        vAxisY = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
        vAxisZ = normalize(normalMatrix * vec3(0.0, 0.0, 1.0));`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D detailNormal;
        uniform sampler2D detailRough;
        uniform sampler2D detailPeel;
        uniform float detailScale;
        uniform float detailStrength;
        uniform float roughAmount;
        uniform vec3 scatterColour;
        uniform float scatterPower;
        varying vec3 vDetailPosition;
        varying vec3 vDetailNormal;
        varying vec3 vAxisX;
        varying vec3 vAxisY;
        varying vec3 vAxisZ;
        vec3 detailWeights() {
          vec3 w = pow(abs(normalize(vDetailNormal)), vec3(4.0));
          return w / max(w.x + w.y + w.z, 0.0001);
        }
        vec3 triplanarBend(sampler2D map, float scale) {
          vec3 w = detailWeights();
          vec3 p = vDetailPosition * scale;
          vec2 x = texture2D(map, p.zy).xy * 2.0 - 1.0;
          vec2 y = texture2D(map, p.xz).xy * 2.0 - 1.0;
          vec2 z = texture2D(map, p.xy).xy * 2.0 - 1.0;
          return (vAxisZ * x.x + vAxisY * x.y) * w.x
               + (vAxisX * y.x + vAxisZ * y.y) * w.y
               + (vAxisX * z.x + vAxisY * z.y) * w.z;
        }`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        {
          vec3 w = detailWeights();
          vec3 p = vDetailPosition * 1.7;
          float r = texture2D(detailRough, p.zy).g * w.x + texture2D(detailRough, p.xz).g * w.y
                  + texture2D(detailRough, p.xy).g * w.z;
          roughnessFactor = clamp(roughnessFactor * mix(1.0, r * 1.7, roughAmount), 0.04, 1.0);
        }`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        normal = normalize(normal + triplanarBend(detailNormal, detailScale) * detailStrength);`)
      .replace('#include <clearcoat_normal_fragment_maps>', `#include <clearcoat_normal_fragment_maps>
        #ifdef USE_CLEARCOAT
          clearcoatNormal = normalize(clearcoatNormal + triplanarBend(detailPeel, 2.2) * 0.012);
        #endif`)
      // Light entering a thin lens from behind and scattering back toward the viewer.
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        if (scatterPower > 0.0) {
          vec3 viewDirection = normalize(vViewPosition);
          vec3 lightDirection = normalize((viewMatrix * vec4(0.55, 0.55, -0.63, 0.0)).xyz);
          float through = pow(clamp(dot(viewDirection, -(lightDirection + normal * 0.35)), 0.0, 1.0), 3.0);
          float wrap = clamp((dot(normal, lightDirection) + 0.6) / 1.6, 0.0, 1.0);
          totalEmissiveRadiance += scatterColour * scatterPower * (through * 1.6 + wrap * 0.35 + 0.12);
        }`);
  };
}

export function dressMaterials(asset, maps) {
  const replaced = new Map();
  asset.traverse((object) => {
    if (!object.isMesh || !object.material) return;
    object.castShadow = true;
    const source = object.material;
    if (!replaced.has(source)) replaced.set(source, dress(source, maps));
    object.material = replaced.get(source);
  });
  for (const [before, after] of replaced) if (before !== after) before.dispose();
}

function dress(source, maps) {
  const name = source.name;
  const options = { normal: maps.grain, normalStrength: .02, scale: 6, roughAmount: .35 };
  let material = source;
  if (name === 'Alloy_Paint') {
    material = new THREE.MeshPhysicalMaterial({
      name, color: new THREE.Color().setRGB(.135, .19, .28), metalness: .72, roughness: .36,
      clearcoat: 1, clearcoatRoughness: .045, envMapIntensity: 1.05,
    });
    Object.assign(options, { normal: maps.flake, normalStrength: .075, scale: 5, roughAmount: .25, coat: true });
  } else if (name === 'Smoked_Glass') {
    material = new THREE.MeshPhysicalMaterial({
      name, color: source.color, metalness: .25, roughness: .06, clearcoat: 1, clearcoatRoughness: .03,
    });
    Object.assign(options, { normalStrength: 0, roughAmount: .5 });
  } else if (name === 'Tyre rubber') {
    material.roughness = .82;
    Object.assign(options, { normalStrength: .22, scale: 9, roughAmount: .6 });
  } else if (name === 'Wheel alloy') {
    material.roughness = .3;
    Object.assign(options, { normalStrength: .025, scale: 14, roughAmount: .7 });
  } else if (name === 'Interior trim') {
    Object.assign(options, { normalStrength: .12, scale: 10 });
  } else {
    // Several source materials were mirror-smooth (roughness 0), which reads as flat plastic.
    material.roughness = Math.max(material.roughness, .22);
    options.normalStrength = .008;
  }
  if (/redlight|tail/i.test(name)) options.scatter = { colour: 0xff1608, power: .55 };
  else if (/headlight|light5|led|Headlamp/i.test(name)) options.scatter = { colour: 0x9fc4ff, power: .22 };
  material.side = THREE.DoubleSide;
  material.shadowSide = THREE.DoubleSide;
  patchMaterial(material, maps, options);
  return material;
}

/* ---------- 5. HDR sky ---------- */

// A studio-at-dusk sky with values well above 1.0, used to light and reflect in the car.
export function createSkyEnvironment(renderer) {
  const width = 512;
  const height = 256;
  const data = new Float32Array(width * height * 4);
  const colour = (hex) => new THREE.Color(hex).toArray();
  const zenith = colour('#1b2942');
  const horizon = colour('#7d8aa3');
  const ground = colour('#15161a');
  const glow = colour('#ff9566');
  // [azimuth, elevation, half width, half height, colour, strength]
  const panels = [
    [2.13, .86, .46, .14, colour('#d7e9ff'), 5.2],
    [-1.93, 1.28, 1.10, .09, colour('#ffe6d6'), 4.6],
    [-.83, .38, .42, .17, colour('#ff8d61'), 5.0],
    [1.40, .07, .36, .11, colour('#a4b4ce'), 1.8],
    [3.05, .15, .25, .14, colour('#9eb7db'), 2.4],
  ];
  for (let y = 0; y < height; y++) {
    const elevation = ((y + .5) / height - .5) * Math.PI;
    for (let x = 0; x < width; x++) {
      const u = (x + .5) / width;
      const azimuth = (u - .5) * Math.PI * 2;
      const up = Math.max(0, Math.sin(elevation));
      const cloud = Math.max(0, fbm(u, y / height, 6, 5, 41) - .48) * 1.4 * up;
      const sunset = Math.exp(-((elevation - .04) ** 2) / .012) * (.35 + .65 * Math.max(0, Math.cos(azimuth + .83))) * .9;
      const rgb = [0, 1, 2].map((i) => elevation < 0
        ? ground[i] + (horizon[i] * .25 - ground[i] * .25) * Math.exp(elevation * 9)
        : horizon[i] + (zenith[i] - horizon[i]) * Math.pow(up, .45) + cloud * .5 + glow[i] * sunset);
      for (const [a, e, w, h, tint, strength] of panels) {
        const da = Math.atan2(Math.sin(azimuth - a), Math.cos(azimuth - a)) / w;
        const de = (elevation - e) / h;
        const soft = Math.exp(-(da ** 4) - de ** 4);
        for (let i = 0; i < 3; i++) rgb[i] += tint[i] * strength * soft;
      }
      data.set([...rgb, 1], (y * width + x) * 4);
    }
  }
  const sky = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  sky.mapping = THREE.EquirectangularReflectionMapping;
  sky.colorSpace = THREE.LinearSRGBColorSpace;
  sky.magFilter = sky.minFilter = THREE.LinearFilter;
  sky.needsUpdate = true;
  const generator = new THREE.PMREMGenerator(renderer);
  const map = generator.fromEquirectangular(sky);
  generator.dispose();
  sky.dispose();
  return map;
}

/* ---------- 6. Soft shadows ---------- */

function softShadows() {
  const light = new THREE.DirectionalLight(0xdfe8ff, .7);
  light.position.set(-1.4, 6, 2.2);
  light.castShadow = true;
  light.shadow.mapSize.set(1024, 1024);
  Object.assign(light.shadow.camera, { left: -4.5, right: 4.5, top: 4.5, bottom: -4.5, near: 1, far: 12 });
  light.shadow.radius = 9;
  light.shadow.blurSamples = 20;
  light.shadow.bias = -.0005;
  const catcher = new THREE.Mesh(new THREE.PlaneGeometry(11, 8), new THREE.ShadowMaterial({
    opacity: .55, depthWrite: false,
  }));
  catcher.rotation.x = -Math.PI / 2;
  catcher.position.y = -.004;
  catcher.receiveShadow = true;
  return { light, catcher };
}

/* ---------- 7. Planar reflection ---------- */

function planarReflection(resolution) {
  const mirror = new Reflector(new THREE.PlaneGeometry(12, 8), {
    textureWidth: resolution,
    textureHeight: resolution / 2,
    multisample: 2,
    clipBias: .002,
    shader: {
      name: 'CarvexoFloorMirror',
      uniforms: {
        color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null },
        roughMap: { value: null },
      },
      vertexShader: `
        uniform mat4 textureMatrix;
        varying vec4 mirrorUv;
        varying vec2 floorUv;
        void main() {
          floorUv = uv;
          mirrorUv = textureMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D tDiffuse;
        uniform sampler2D roughMap;
        varying vec4 mirrorUv;
        varying vec2 floorUv;
        void main() {
          vec2 base = mirrorUv.xy / mirrorUv.w;
          float grain = texture2D(roughMap, floorUv * vec2(9.0, 6.0)).g;
          vec4 sum = vec4(0.0);
          float spread = 0.0025 + grain * 0.006;
          for (int i = 0; i < 16; i++) {
            float angle = float(i) * 2.39996;
            float ring = sqrt((float(i) + 0.5) / 16.0);
            sum += texture2D(tDiffuse, base + vec2(cos(angle), sin(angle) * 1.7) * ring * spread);
          }
          sum /= 16.0;
          float edge = 1.0 - smoothstep(0.22, 0.5, length((floorUv - 0.5) * vec2(1.0, 1.15)));
          float strength = 0.23 * edge;
          gl_FragColor = vec4(sum.rgb * strength, sum.a * strength);
        }`,
    },
  });
  const material = mirror.material;
  material.transparent = true;
  material.depthWrite = false;
  material.blending = THREE.CustomBlending;
  material.blendSrc = THREE.OneFactor;
  material.blendDst = THREE.OneMinusSrcAlphaFactor;
  mirror.rotation.x = -Math.PI / 2;
  mirror.position.y = -.01;
  return mirror;
}

/* ---------- 9. Particles ---------- */

function particleField(count) {
  const position = new Float32Array(count * 3);
  const seed = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    position.set([(hash(i, 1, 5) - .5) * 11, hash(i, 2, 5) ** 1.5 * 3.2, (hash(i, 3, 5) - .5) * 6], i * 3);
    seed[i] = hash(i, 4, 5);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('seed', new THREE.BufferAttribute(seed, 1));
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      time: { value: 0 }, travel: { value: 0 }, speed: { value: 0 }, pixelRatio: { value: 1 },
    },
    vertexShader: `
      attribute float seed;
      uniform float time;
      uniform float travel;
      uniform float speed;
      uniform float pixelRatio;
      varying float alpha;
      varying vec2 heading;
      void main() {
        vec3 p = position;
        p.x = mod(p.x + 5.5 + travel * (0.8 + seed * 0.5) + time * 0.04 * (seed - 0.3), 11.0) - 5.5;
        p.y = mod(p.y + time * (0.015 + seed * 0.03), 3.2) + 0.03;
        p.z += sin(time * 0.2 + seed * 30.0) * 0.12;
        vec4 view = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * view;
        vec4 ahead = projectionMatrix * modelViewMatrix * vec4(p + vec3(0.2, 0.0, 0.0), 1.0);
        vec2 move = ahead.xy / ahead.w - gl_Position.xy / gl_Position.w;
        heading = normalize(vec2(move.x, -move.y));
        float twinkle = 0.65 + 0.35 * sin(time * (0.6 + seed) + seed * 40.0);
        alpha = (0.07 + seed * 0.17) * twinkle * (1.0 - smoothstep(4.0, 5.5, abs(p.x)));
        // Stay clear of the copy on the left of the screen.
        alpha *= mix(0.12, 1.0, smoothstep(-0.45, 0.15, gl_Position.x / gl_Position.w));
        gl_PointSize = pixelRatio * (1.2 + seed * seed * 2.6) * (1.0 + speed * 3.0) * (9.0 / -view.z);
      }`,
    fragmentShader: `
      uniform float speed;
      varying float alpha;
      varying vec2 heading;
      void main() {
        vec2 q = gl_PointCoord - 0.5;
        float along = dot(q, heading);
        float across = dot(q, vec2(-heading.y, heading.x)) * (1.0 + speed * 3.0);
        float dot_ = 1.0 - smoothstep(0.12, 0.5, length(vec2(along, across)));
        gl_FragColor = vec4(vec3(0.95, 0.72, 0.55), dot_ * alpha);
      }`,
  });
  const points = new THREE.Points(geometry, material);
  points.frustumCulled = false;
  return points;
}

/* ---------- 10. Volumetric light ---------- */

function lightShaft(from, to, radius, colour, strength) {
  const direction = new THREE.Vector3().subVectors(to, from);
  const length = direction.length();
  const geometry = new THREE.ConeGeometry(radius, length, 40, 1, true);
  geometry.translate(0, -length / 2, 0); // apex at the light source
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    uniforms: {
      tint: { value: new THREE.Color(colour) }, strength: { value: strength }, time: { value: 0 },
    },
    vertexShader: `
      varying vec3 viewNormal;
      varying vec3 viewPosition;
      varying vec3 local;
      varying float along;
      void main() {
        along = 1.0 - uv.y;
        local = position;
        viewNormal = normalize(normalMatrix * normal);
        vec4 view = modelViewMatrix * vec4(position, 1.0);
        viewPosition = view.xyz;
        gl_Position = projectionMatrix * view;
      }`,
    fragmentShader: `
      uniform vec3 tint;
      uniform float strength;
      uniform float time;
      varying vec3 viewNormal;
      varying vec3 viewPosition;
      varying vec3 local;
      varying float along;
      float noise(vec3 p) {
        vec3 i = floor(p);
        vec3 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        float n = dot(i, vec3(1.0, 57.0, 113.0));
        vec4 a = fract(sin(vec4(n, n + 1.0, n + 57.0, n + 58.0)) * 43758.5453);
        vec4 b = fract(sin(vec4(n + 113.0, n + 114.0, n + 170.0, n + 171.0)) * 43758.5453);
        vec4 m = mix(a, b, f.z);
        return mix(mix(m.x, m.y, f.x), mix(m.z, m.w, f.x), f.y);
      }
      void main() {
        float core = pow(abs(dot(normalize(viewNormal), normalize(-viewPosition))), 2.5);
        float falloff = smoothstep(0.0, 0.22, along) * pow(1.0 - along, 1.4);
        float haze = 0.45 + 1.1 * noise(local * 2.3 + vec3(0.0, time * 0.12, time * 0.05));
        gl_FragColor = vec4(tint, core * falloff * haze * strength);
      }`,
  });
  const shaft = new THREE.Mesh(geometry, material);
  shaft.position.copy(from);
  shaft.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), direction.normalize());
  return shaft;
}

/* ---------- 11. Motion blur (spinning wheels) ---------- */

export function createWheelBlur(model) {
  const wheels = [];
  model.traverse((object) => { if (/^Wheel(FL|FR|RL|RR)$/.test(object.name)) wheels.push(object); });
  const groups = [];
  for (const wheel of wheels) {
    const ghosts = [.07, .14, .21, .28].map((lag, index) => {
      const ghost = wheel.clone(true);
      ghost.name = wheel.name + '-blur';
      ghost.traverse((mesh) => {
        if (!mesh.isMesh) return;
        const patch = mesh.material.onBeforeCompile;
        const key = mesh.material.customProgramCacheKey;
        mesh.material = mesh.material.clone();
        mesh.material.onBeforeCompile = patch;
        mesh.material.customProgramCacheKey = key;
        mesh.material.transparent = true;
        mesh.material.depthWrite = false;
        mesh.material.opacity = .3 - index * .055;
        mesh.castShadow = false;
      });
      ghost.visible = false;
      wheel.parent.add(ghost);
      return { ghost, lag };
    });
    groups.push({ wheel, ghosts });
  }
  return {
    ghosts: groups.flatMap(({ ghosts }) => ghosts.map(({ ghost }) => ghost)),
    update(speed) {
      for (const { wheel, ghosts } of groups) {
        for (const { ghost, lag } of ghosts) {
          ghost.visible = speed > .03;
          ghost.position.copy(wheel.position);
          ghost.rotation.copy(wheel.rotation);
          ghost.rotation.z -= lag * Math.min(1, speed * 1.4);
        }
      }
    },
  };
}

/* ---------- Effects rig: everything around the car ---------- */

export function createEffects(maps, mobile) {
  const shadows = softShadows();
  const mirror = planarReflection(mobile ? 512 : 1024);
  mirror.material.uniforms.roughMap.value = maps.rough;
  const particles = particleField(mobile ? 130 : 320);
  const vec = (x, y, z) => new THREE.Vector3(x, y, z);
  const shafts = [
    lightShaft(vec(-2.4, 4.6, -.6), vec(-.3, 0, .2), 1.35, '#b9d2ff', .048),
    lightShaft(vec(2.8, 4.0, -1.8), vec(.7, .1, 0), 1.2, '#ff9a6c', .055),
  ];
  const beams = [-.63, .63].map((z) => lightShaft(vec(-2.05, .66, z), vec(-4.9, .02, z * 1.5), .5, '#a9c8ff', .1));
  const rig = new THREE.Group();
  rig.add(shadows.light, shadows.light.target, shadows.catcher, mirror, particles, ...shafts, ...beams);

  // The mirror must only see the car, not the floor layers lying on top of it.
  const mirrorRender = mirror.onBeforeRender;
  const hidden = [shadows.catcher, particles, ...shafts, ...beams];
  const floorExtras = [];
  mirror.onBeforeRender = (...args) => {
    const all = [...hidden, ...floorExtras];
    const before = all.map((item) => item.visible);
    for (const item of all) item.visible = false;
    mirrorRender.apply(mirror, args);
    all.forEach((item, index) => { item.visible = before[index]; });
  };

  return {
    rig,
    floorExtras,
    // Anything listed here is left out of the ambient occlusion depth pass.
    notSolid: () => [mirror, ...hidden, ...floorExtras],
    update({ time, x, distance, speed, pixelRatio, beam, open }) {
      rig.position.x = x;
      particles.material.uniforms.time.value = time;
      particles.material.uniforms.travel.value = distance % 11;
      particles.material.uniforms.speed.value = speed;
      particles.material.uniforms.pixelRatio.value = pixelRatio;
      for (const shaft of [...shafts, ...beams]) shaft.material.uniforms.time.value = time;
      for (const shaft of beams) {
        shaft.visible = beam > .01 && open < .01;
        shaft.material.uniforms.strength.value = .1 * beam;
      }
    },
    dispose() {
      rig.traverse((object) => {
        if (object.geometry) object.geometry.dispose();
        if (object.material) object.material.dispose();
      });
      shadows.light.shadow.dispose();
      mirror.getRenderTarget().dispose();
    },
  };
}

/* ---------- 4 and 12. Ambient occlusion and colour grade ---------- */

const gradeShader = {
  name: 'CarvexoGrade',
  uniforms: { tDiffuse: { value: null }, time: { value: 0 } },
  vertexShader: `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: `
    uniform sampler2D tDiffuse;
    uniform float time;
    varying vec2 vUv;
    void main() {
      vec4 pixel = texture2D(tDiffuse, vUv);
      float cover = clamp(pixel.a, 0.0, 1.0);
      vec3 c = pixel.rgb / max(cover, 0.001);
      float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
      // Cool shadows, copper highlights (the Carvexo accent), a little more contrast.
      c *= mix(vec3(0.92, 0.98, 1.09), vec3(1.07, 1.0, 0.93), smoothstep(0.12, 0.75, luma));
      vec3 curved = clamp(c, 0.0, 1.0);
      curved = curved * curved * (3.0 - 2.0 * curved);
      c = mix(c, curved, 0.24);
      c = mix(vec3(dot(c, vec3(0.2126, 0.7152, 0.0722))), c, 1.08);
      float grain = fract(sin(dot(gl_FragCoord.xy + fract(time) * 91.7, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
      c += grain * 0.022;
      // Leave faint glows untouched so they still blend with the page behind.
      gl_FragColor = vec4(mix(pixel.rgb, max(c, 0.0) * cover, smoothstep(0.2, 0.9, cover)), pixel.a);
    }`,
};

export function createPost(renderer, scene, camera, notSolid) {
  const target = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.addPass(new RenderPass(scene, camera));

  const occlusion = new GTAOPass(scene, camera, 1, 1);
  occlusion.updateGtaoMaterial({ radius: .32, distanceExponent: 1.3, thickness: .8, scale: 1.25, samples: 16 });
  occlusion.updatePdMaterial({ radius: 6, samples: 16, lumaPhi: 10, depthPhi: 2, normalPhi: 3 });
  const hideDefault = occlusion._overrideVisibility.bind(occlusion);
  occlusion._overrideVisibility = () => {
    hideDefault();
    for (const item of notSolid()) {
      if (!item.visible) continue;
      item.visible = false;
      occlusion._visibilityCache.push(item);
    }
  };
  composer.addPass(occlusion);
  composer.addPass(new OutputPass());
  const grade = new ShaderPass(gradeShader);
  composer.addPass(grade);

  return {
    occlusion,
    setSize(width, height, pixelRatio) {
      composer.setPixelRatio(pixelRatio);
      composer.setSize(width, height);
    },
    render(time) {
      grade.uniforms.time.value = time;
      composer.render();
    },
    dispose() {
      for (const pass of composer.passes) pass.dispose?.();
      composer.dispose();
    },
  };
}
