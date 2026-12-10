import * as THREE from 'three';

/**
 * A tiny scene compiler.
 *
 * The cursor swarm never touches a mesh. It edits `.model-row` DOM nodes —
 * one row is four lines of "scene code". This file watches those nodes and
 * compiles them into Three.js objects:
 *
 *   data-model="box|sphere|torus|cone"
 *   --x / --y / --z / --scale / --rot / --color   (CSS variables)
 *
 * Deleting a row removes the mesh. Changing a variable glides the mesh.
 * Code volume (rows × 4) is exposed on `window.__CURSOR_SWARM_CODE_VOLUME__`
 * so the swarm pool grows with the live scene graph.
 */
const root = document.getElementById('model-root');
const canvas = document.getElementById('model-canvas');
const tree = document.getElementById('model-tree');
const emptyEl = document.getElementById('model-empty');
const codeEl = document.getElementById('code-lines');
const cursorEl = document.getElementById('cursor-count');

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x05070d, 0.026);

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 100);
camera.position.set(6.5, 5.2, 9.5);
camera.lookAt(0, 0.9, 0);

scene.add(new THREE.AmbientLight(0xffffff, 0.55));
const key = new THREE.DirectionalLight(0xffffff, 2.2);
key.position.set(5, 8, 6);
scene.add(key);
const fill = new THREE.PointLight(0x0d99ff, 28, 40, 2);
fill.position.set(-6, 2, 4);
scene.add(fill);

const grid = new THREE.GridHelper(24, 24, 0x1b3a5c, 0x102033);
grid.position.y = 0;
scene.add(grid);

const floor = new THREE.Mesh(
  new THREE.PlaneGeometry(24, 24),
  new THREE.MeshStandardMaterial({ color: 0x070b12, metalness: 0.1, roughness: 0.9 }),
);
floor.rotation.x = -Math.PI / 2;
floor.position.y = -0.01;
scene.add(floor);

const group = new THREE.Group();
scene.add(group);

const entries = new Map();
const scratchPos = new THREE.Vector3();
const scratchScale = new THREE.Vector3();
const scratchColor = new THREE.Color();

function num(value, fallback) {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readSpec(row) {
  const styles = getComputedStyle(row);
  return {
    id: row.dataset.modelId,
    type: row.dataset.model || 'box',
    x: num(styles.getPropertyValue('--x'), 0),
    y: num(styles.getPropertyValue('--y'), 0.7),
    z: num(styles.getPropertyValue('--z'), 0),
    scale: Math.max(0.1, num(styles.getPropertyValue('--scale'), 1)),
    rot: num(styles.getPropertyValue('--rot'), 0),
    color: (styles.getPropertyValue('--color') || '#0D99FF').trim(),
  };
}

function geometryFor(type) {
  if (type === 'sphere') return new THREE.SphereGeometry(0.72, 32, 20);
  if (type === 'torus') return new THREE.TorusGeometry(0.66, 0.24, 18, 42);
  if (type === 'cone') return new THREE.ConeGeometry(0.72, 1.45, 26);
  return new THREE.BoxGeometry(1.2, 1.2, 1.2);
}

function createEntry(spec) {
  const material = new THREE.MeshStandardMaterial({
    color: spec.color,
    metalness: 0.35,
    roughness: 0.32,
    emissive: spec.color,
    emissiveIntensity: 0.08,
  });
  const mesh = new THREE.Mesh(geometryFor(spec.type), material);
  mesh.position.set(spec.x, spec.y, spec.z);
  mesh.scale.setScalar(spec.scale);
  mesh.rotation.y = spec.rot;
  group.add(mesh);
  return { mesh, material, target: spec };
}

function applyTarget(entry, spec) {
  entry.target = spec;
}

function sync() {
  const rows = [...tree.querySelectorAll('.model-row')];
  const ids = new Set(rows.map((row) => row.dataset.modelId));

  for (const [id, entry] of [...entries]) {
    if (!ids.has(id)) {
      group.remove(entry.mesh);
      entry.mesh.geometry.dispose();
      entry.material.dispose();
      entries.delete(id);
    }
  }

  for (const row of rows) {
    const spec = readSpec(row);
    if (!spec.id) continue;
    const entry = entries.get(spec.id);
    if (entry) applyTarget(entry, spec);
    else entries.set(spec.id, createEntry(spec));
  }

  // One scene-graph row compiles to roughly eight lines of Three.js code
  // (geometry + material + transform + scene wiring), so a 12-row scene is
  // ~96 lines of live code. The overlay turns every 6 lines into one agent.
  const codeLines = rows.length * 8;
  window.__CURSOR_SWARM_CODE_VOLUME__ = codeLines;
  codeEl.textContent = String(codeLines);
  emptyEl.style.display = rows.length ? 'none' : 'block';
}

const observer = new MutationObserver(sync);
observer.observe(tree, {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['style', 'data-model', 'data-model-id'],
});
sync();

const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const t = clock.getElapsedTime();

  camera.position.x = Math.sin(t * 0.13) * 9.6;
  camera.position.z = Math.cos(t * 0.13) * 9.6;
  camera.lookAt(0, 0.9, 0);

  for (const entry of entries.values()) {
    const target = entry.target;
    scratchPos.set(target.x, target.y, target.z);
    scratchScale.setScalar(target.scale);
    entry.mesh.position.lerp(scratchPos, 0.12);
    entry.mesh.scale.lerp(scratchScale, 0.12);
    entry.mesh.rotation.y += (target.rot - entry.mesh.rotation.y) * 0.12;
    if (scratchColor.set(target.color)) {
      entry.material.color.lerp(scratchColor, 0.1);
      entry.material.emissive.lerp(scratchColor, 0.1);
    }
  }

  renderer.render(scene, camera);
}
animate();

setInterval(() => {
  const state = window.__cursorSwarm?.getState?.();
  const active = state?.swarm?.active ?? state?.cursors?.length ?? 0;
  cursorEl.textContent = String(active);
}, 250);

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

window.__threeModeler = { scene, entries, camera };
