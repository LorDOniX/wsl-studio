import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { createTerrain } from './terrain';
import { connectWslStudio, type CameraAction } from './wsl-studio-bridge';

const container = document.getElementById('app')!;
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(container.clientWidth, container.clientHeight);
container.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#9cc4e4');
scene.fog = new THREE.Fog('#9cc4e4', 220, 520);

const camera = new THREE.PerspectiveCamera(55, container.clientWidth / container.clientHeight, 0.5, 2000);
const HOME = new THREE.Vector3(160, 130, 160);
camera.position.copy(HOME);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.49;

scene.add(new THREE.HemisphereLight('#dfefff', '#3a3326', 0.9));
const sun = new THREE.DirectionalLight('#fff4dc', 1.6);
sun.position.set(-120, 200, 80);
scene.add(sun);

const SIZE = 300;
const terrain = createTerrain({ size: SIZE, segments: 160, height: 70 });
scene.add(terrain);

const water = new THREE.Mesh(
  new THREE.PlaneGeometry(SIZE * 3, SIZE * 3).rotateX(-Math.PI / 2),
  new THREE.MeshStandardMaterial({ color: '#2b6ea3', transparent: true, opacity: 0.85, roughness: 0.3 }),
);
water.position.y = 70 * 0.28 + 0.2;
scene.add(water);

function setCamera(action: CameraAction) {
  controls.target.set(0, 20, 0);
  if (action === 'reset') camera.position.copy(HOME);
  else if (action === 'fit') camera.position.set(0, 330, 330);
  else if (action === 'top') camera.position.set(0, 420, 0.01);
  else if (action === 'front') camera.position.set(0, 60, 260);
  controls.update();
}
setCamera('reset');

const bridge = connectWslStudio({ app: 'three-terrain', renderer, onCamera: setCamera });

window.addEventListener('resize', () => {
  camera.aspect = container.clientWidth / container.clientHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(container.clientWidth, container.clientHeight);
});

renderer.setAnimationLoop(() => {
  controls.update();
  renderer.render(scene, camera);
  bridge.frame();
});

// HMR: při výměně modulu uklidit, ať nevznikají dvě smyčky a dva canvasy.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    renderer.setAnimationLoop(null);
    bridge.dispose();
    renderer.dispose();
    container.innerHTML = '';
  });
}
