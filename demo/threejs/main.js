import * as THREE from 'three';

/**
 * A real Three.js scene embedded in a page that cursor-swarm can edit.
 *
 * Two ways in, and they are genuinely different:
 *
 * 1. **CSS** — the scene reads the `--accent` CSS variable every frame, so a
 *    cursor that edits a stylesheet "paints" the 3D object.
 * 2. **Bridge** — the scene registers targets on `window.cursorSwarmBridge`
 *    (`orbit`, `knot-spin`, `knot-color`, `knot-reset`). A cursor then flies
 *    onto the canvas, presses, and drags: the overlay tweens a number, this
 *    file writes it into the camera / mesh. WebGL still never sees the cursor;
 *    the page is the only code that touches the renderer.
 */

const root = document.getElementById('three-root');
const canvas = document.getElementById('three-canvas');
const accentText = document.getElementById('three-accent');
const fpsText = document.getElementById('three-fps');

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x05070d, 0.028);

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(0, 1.15, 7.4);
camera.lookAt(0, 0, 0);

scene.add(new THREE.AmbientLight(0xffffff, 0.55));

const key = new THREE.DirectionalLight(0xffffff, 2.4);
key.position.set(4.5, 6.5, 5);
scene.add(key);

const rim = new THREE.PointLight(0x0d99ff, 36, 40, 2);
rim.position.set(-5.5, -2.5, 4.5);
scene.add(rim);

const accent = new THREE.Color('#0d99ff');
const material = new THREE.MeshStandardMaterial({
  color: accent,
  metalness: 0.58,
  roughness: 0.16,
  emissive: accent,
  emissiveIntensity: 0.16,
});
const knot = new THREE.Mesh(new THREE.TorusKnotGeometry(1.24, 0.37, 180, 28), material);
knot.rotation.x = 0.32;
scene.add(knot);

const wire = new THREE.Mesh(
  new THREE.IcosahedronGeometry(2.65, 1),
  new THREE.MeshBasicMaterial({ color: 0x1b2a44, wireframe: true, transparent: true, opacity: 0.32 }),
);
scene.add(wire);

const particleCount = 420;
const positions = new Float32Array(particleCount * 3);
for (let i = 0; i < particleCount; i += 1) {
  const radius = 3.4 + Math.random() * 6.2;
  const theta = Math.random() * Math.PI * 2;
  const phi = Math.acos(2 * Math.random() - 1);
  positions[i * 3] = radius * Math.sin(phi) * Math.cos(theta);
  positions[i * 3 + 1] = radius * Math.cos(phi) * 0.72;
  positions[i * 3 + 2] = radius * Math.sin(phi) * Math.sin(theta);
}
const particles = new THREE.BufferGeometry();
particles.setAttribute('position', new THREE.BufferAttribute(positions, 3));
const stars = new THREE.Points(
  particles,
  new THREE.PointsMaterial({
    color: 0x6ea8ff,
    size: 0.035,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
  }),
);
scene.add(stars);

const scratch = new THREE.Color();
function readAccent() {
  const raw = getComputedStyle(root).getPropertyValue('--accent').trim();
  try {
    return scratch.set(raw || '#0d99ff');
  } catch {
    return scratch.set('#0d99ff');
  }
}

const clock = new THREE.Clock();
let frames = 0;
let lastFpsAt = performance.now();

/* Bridge state: everything a cursor is allowed to drive. Degrees / hex only, so
   the payloads stay readable in a log. */
const runtime = { orbit: 0, spin: 0, spinX: 0.32, color: null };
const deg = (value) => (value * Math.PI) / 180;

function animate() {
  requestAnimationFrame(animate);
  const t = clock.getElapsedTime();

  knot.rotation.y = t * 0.36 + deg(runtime.spin);
  knot.rotation.z = t * 0.12;
  knot.rotation.x = runtime.spinX;
  knot.position.y = Math.sin(t * 0.85) * 0.12;

  wire.rotation.y = -t * 0.075;
  wire.rotation.x = t * 0.05;
  stars.rotation.y = t * 0.018;

  const azimuth = deg(runtime.orbit);
  camera.position.x = Math.sin(azimuth) * 7.4;
  camera.position.z = Math.cos(azimuth) * 7.4;
  camera.position.y = 1.15 + Math.sin(azimuth * 2) * 0.22;
  camera.lookAt(0, 0, 0);

  const next = runtime.color ? scratch.set(runtime.color) : readAccent();
  material.color.lerp(next, 0.08);
  material.emissive.lerp(next, 0.08);
  rim.color.lerp(next, 0.08);

  frames += 1;
  const now = performance.now();
  if (now - lastFpsAt > 500) {
    fpsText.textContent = `${Math.round((frames * 1000) / (now - lastFpsAt))} FPS`;
    frames = 0;
    lastFpsAt = now;
  }

  renderer.render(scene, camera);
}
animate();

setInterval(() => {
  accentText.textContent = getComputedStyle(root).getPropertyValue('--accent').trim() || '#0D99FF';
}, 220);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

window.__threeDemo = { scene, renderer, knot, camera };

/* -------------------------------------------------------------------------- */
/* Bridge registration                                                        */
/* -------------------------------------------------------------------------- */

/**
 * These four targets are the whole contract with the overlay: an anchor element
 * (`get`, an object with `getBoundingClientRect`) plus a `set`. The overlay has
 * no idea what a torus knot is, and it never needs one — it interpolates a
 * number and calls `set` sixty times a second.
 */
function registerBridge() {
  const bridge = window.cursorSwarmBridge;
  if (!bridge) return false;
  bridge.register({
    orbit: {
      element: canvas,
      description: 'Camera azimuth around the scene, in degrees',
      get: () => runtime.orbit,
      set: (prop, value) => {
        if (prop === 'orbit' || prop === 'azimuth') runtime.orbit = Number(value);
      },
    },
    'knot-spin': {
      element: canvas,
      description: 'Torus knot spin offset (spin, spinX in degrees or radians)',
      get: (prop) => runtime[prop],
      set: (prop, value) => {
        if (prop === 'spin' || prop === 'spinX') runtime[prop] = Number(value);
      },
    },
    'knot-color': {
      element: canvas,
      description: 'Material colour (#rrggbb) — overrides the --accent CSS feed',
      get: () => runtime.color ?? `#${material.color.getHexString()}`,
      set: (prop, value) => {
        if (prop !== 'color') return;
        runtime.color = String(value);
      },
    },
    'knot-reset': {
      element: canvas,
      description: 'call reset(): hand the scene back to its --accent / idle motion',
      call: (method) => {
        if (method !== 'reset') return;
        runtime.orbit = 0;
        runtime.spin = 0;
        runtime.spinX = 0.32;
        runtime.color = null;
      },
    },
  });
  return true;
}

if (!registerBridge()) {
  const timer = setInterval(() => {
    if (registerBridge()) clearInterval(timer);
  }, 50);
  setTimeout(() => clearInterval(timer), 15000);
}

// Small helper for the recording script: it can wait until the scene is live.
window.__threeReady = true;
