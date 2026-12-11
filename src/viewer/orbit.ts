import * as THREE from 'three';

/** Radians per CSS pixel of drag: a drag as long as the viewport is tall turns 324° (OrbitControls' speed with rotateSpeed 0.9). */
export const rotateRadPerPixel = (viewportHeight: number): number => (2 * Math.PI * 0.9) / Math.max(1, viewportHeight);

/** Make `camera.up` the camera's current screen-up, so a later `lookAt` (OrbitControls.update) keeps the orientation. */
export function syncUp(camera: THREE.Camera): void {
  camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
}

const _pivot = new THREE.Vector3();
const _right = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _q = new THREE.Quaternion();

/**
 * Free rotation for a pointer move of (dx, dy) CSS pixels: a horizontal move turns about the screen's vertical
 * axis, a vertical move about its horizontal axis, with no pole to stop at.
 * Camera and orbit target turn together about `pivot`, so the pivot keeps its place on screen and the camera
 * keeps looking at the target from the same distance.
 */
export function orbitAbout(
  camera: THREE.Camera,
  target: THREE.Vector3,
  pivot: THREE.Vector3,
  dx: number,
  dy: number,
  radPerPixel: number,
): void {
  const p = _pivot.copy(pivot); // `pivot` may be `target` itself
  _right.set(1, 0, 0).applyQuaternion(camera.quaternion);
  // dragging right swings the camera left around the pivot and dragging down swings it up: the model follows the pointer
  _axis.set(0, 1, 0).applyQuaternion(camera.quaternion).multiplyScalar(-dx).addScaledVector(_right, -dy);
  const len = _axis.length();
  if (len === 0) return;
  _q.setFromAxisAngle(_axis.divideScalar(len), len * radPerPixel);
  camera.position.sub(p).applyQuaternion(_q).add(p);
  target.sub(p).applyQuaternion(_q).add(p);
  camera.quaternion.premultiply(_q);
  syncUp(camera);
  camera.updateMatrixWorld();
}

const _look = new THREE.Matrix4();
const _origin = new THREE.Vector3();

/** Orientation of a camera that looks at its target from `dir` (target → camera) with world `up` at the top of the screen. */
export function uprightQuaternion(dir: THREE.Vector3, up: THREE.Vector3): THREE.Quaternion {
  return new THREE.Quaternion().setFromRotationMatrix(_look.lookAt(dir, _origin, up));
}
