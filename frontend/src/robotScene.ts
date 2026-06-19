import * as THREE from "three";
import URDFLoader, { type URDFRobot } from "urdf-loader";
import { resolvePackageUrl } from "./meshUrl";

/** Mount offset of one assembly part onto another (arm tool frame, base, ...). */
export interface Attach {
  tool_frame?: string;
  mount_frame?: string;
  xyz?: number[];
  rpy?: number[];
}

export interface AssemblyPart {
  urdfXml: string;
  attach?: Attach;
}

type AnyObj = THREE.Object3D & {
  isURDFLink?: boolean;
  isURDFVisual?: boolean;
};

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Free GPU resources (geometries, materials, textures) under an object. */
export function disposeObject3D(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose?.();
    const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
    if (!material) return;
    const mats = Array.isArray(material) ? material : [material];
    for (const mat of mats) {
      for (const key of Object.keys(mat)) {
        const value = (mat as unknown as Record<string, unknown>)[key];
        if (value && (value as { isTexture?: boolean }).isTexture) {
          (value as THREE.Texture).dispose();
        }
      }
      mat.dispose();
    }
  });
}

/** Nearest URDFLink ancestor name for an object, or "" if none. */
function owningLink(obj: THREE.Object3D): string {
  let p: THREE.Object3D | null = obj.parent;
  while (p && !(p as AnyObj).isURDFLink) p = p.parent;
  return p ? p.name : "";
}

const COMMON_TOOL_FRAMES = [
  "tool0",
  "flange",
  "tool_frame",
  "ee_link",
  "tcp",
  "gripper_mount_link",
];

/**
 * Resolve the link an end-effector should mount to. Prefers the catalog's
 * declared tool frame, then common conventional names, then the deepest link in
 * the kinematic chain (the chain tip). Returns the robot root only as a last
 * resort — better a visible best-effort than a hard-coded "tool0" that silently
 * drops the EE at the base.
 */
export function findToolFrame(
  robot: URDFRobot,
  preferred?: string,
): THREE.Object3D {
  for (const name of [preferred, ...COMMON_TOOL_FRAMES]) {
    if (!name) continue;
    const obj = robot.getObjectByName(name);
    if (obj) return obj;
  }
  let tip: THREE.Object3D | null = null;
  let bestDepth = -1;
  robot.traverse((c) => {
    if (!(c as AnyObj).isURDFLink) return;
    let depth = 0;
    let p: THREE.Object3D | null = c.parent;
    while (p && p !== robot) {
      depth += 1;
      p = p.parent;
    }
    if (depth > bestDepth) {
      bestDepth = depth;
      tip = c;
    }
  });
  if (!tip) {
    console.warn("robotScene: no tool frame found; mounting EE at robot root");
  }
  return tip ?? robot;
}

/** Group each link's own visual meshes (by owning link name). */
export function collectLinkMeshes(
  robot: URDFRobot,
): Map<string, THREE.Object3D[]> {
  const groups = new Map<string, THREE.Object3D[]>();
  robot.traverse((o) => {
    if ((o as AnyObj).isURDFVisual) {
      const name = owningLink(o);
      if (!name) return;
      const arr = groups.get(name) ?? [];
      arr.push(o);
      groups.set(name, arr);
    }
  });
  return groups;
}

/** Pairs of links directly connected by a joint (always "touch"; ignore). */
export function buildAdjacency(robot: URDFRobot): Set<string> {
  const adj = new Set<string>();
  const joints = robot.joints as Record<string, THREE.Object3D>;
  for (const name of Object.keys(joints)) {
    const joint = joints[name];
    let parent: THREE.Object3D | null = joint.parent;
    while (parent && !(parent as AnyObj).isURDFLink) parent = parent.parent;
    let child: THREE.Object3D | null = null;
    joint.traverse((o) => {
      if (!child && o !== joint && (o as AnyObj).isURDFLink) child = o;
    });
    if (parent && child) adj.add(pairKey(parent.name, (child as THREE.Object3D).name));
  }
  return adj;
}

/** Count intersecting, non-adjacent link pairs using shrunk world AABBs. */
export function selfCollisionCount(
  groups: Map<string, THREE.Object3D[]>,
  adj: Set<string>,
): number {
  const names = [...groups.keys()];
  const center = new THREE.Vector3();
  const size = new THREE.Vector3();
  const boxes = names.map((n) => {
    const box = new THREE.Box3();
    for (const mesh of groups.get(n)!) box.expandByObject(mesh);
    if (!box.isEmpty()) {
      box.getCenter(center);
      box.getSize(size).multiplyScalar(0.8); // shrink to offset AABB over-estimate
      box.setFromCenterAndSize(center, size);
    }
    return box;
  });
  let count = 0;
  for (let i = 0; i < names.length; i++) {
    for (let j = i + 1; j < names.length; j++) {
      if (adj.has(pairKey(names[i], names[j]))) continue;
      if (boxes[i].isEmpty() || boxes[j].isEmpty()) continue;
      if (boxes[i].intersectsBox(boxes[j])) count++;
    }
  }
  return count;
}

/** Deterministic 32-bit PRNG. Same seed -> same sequence. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Stable string -> 32-bit hash (FNV-1a), for deriving a per-robot seed. */
export function hashString(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Sample one joint value within its limits (or +/-pi if unlimited). */
export function sampleJoint(
  robot: URDFRobot,
  name: string,
  rng: () => number = Math.random,
): number {
  const joint = (robot.joints as Record<string, { limit?: { lower?: number; upper?: number } }>)[name];
  const lo = joint?.limit?.lower;
  const hi = joint?.limit?.upper;
  if (typeof lo === "number" && typeof hi === "number" && hi > lo) {
    return lo + rng() * (hi - lo);
  }
  return (rng() * 2 - 1) * Math.PI;
}

export function applyPose(
  robot: URDFRobot,
  pose: Record<string, number>,
): void {
  for (const [name, value] of Object.entries(pose)) {
    robot.setJointValue(name, value);
  }
  robot.updateMatrixWorld(true);
}

/**
 * Rejection-sample a random pose with no self-collision (best-effort). Returns
 * the lowest-collision pose found within `attempts` tries, or null if there are
 * no movable joints. `rng` defaults to Math.random; pass a seeded RNG for
 * reproducible poses.
 */
export function randomizeNonCollidingPose(
  robot: URDFRobot,
  joints: string[],
  rng: () => number = Math.random,
  attempts = 60,
): Record<string, number> | null {
  if (joints.length === 0) return null;
  const groups = collectLinkMeshes(robot);
  const adj = buildAdjacency(robot);

  let best: Record<string, number> | null = null;
  let bestScore = Infinity;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const pose: Record<string, number> = {};
    for (const name of joints) pose[name] = sampleJoint(robot, name, rng);
    applyPose(robot, pose);
    const score = selfCollisionCount(groups, adj);
    if (score < bestScore) {
      bestScore = score;
      best = pose;
    }
    if (score === 0) break;
  }
  if (best) applyPose(robot, best);
  return best;
}

/** Movable (non-fixed) joint names of a robot. */
export function movableJoints(robot: URDFRobot): string[] {
  return Object.entries(robot.joints)
    .filter(([, j]) => (j as { jointType?: string }).jointType !== "fixed")
    .map(([name]) => name);
}

/** Hooks for tracking outstanding mesh loads so a scene reveals all at once. */
export interface LoaderHooks {
  onPending?: () => void; // a mesh load started
  onSettled?: () => void; // a mesh load finished (ok or error)
  onFailed?: (path: string) => void; // a mesh load errored
}

/**
 * Build a URDFLoader that resolves `package://` URLs against `meshBase` and
 * routes load lifecycle through `hooks` (used to reveal the model only once
 * every mesh is in).
 */
export function makeUrdfLoader(
  meshBase: string,
  withCollision: boolean,
  hooks: LoaderHooks = {},
): URDFLoader {
  const l = new URDFLoader();
  l.packages = (pkg: string) => resolvePackageUrl(meshBase, `package://${pkg}`);
  l.parseCollision = withCollision;
  const def = l.loadMeshCb;
  l.loadMeshCb = (
    path: string,
    manager: THREE.LoadingManager,
    done: (mesh: THREE.Object3D, err?: Error) => void,
  ) => {
    hooks.onPending?.();
    def.call(l, path, manager, (mesh: THREE.Object3D, err?: Error) => {
      if (err) {
        console.warn(`robotScene: mesh failed to load: ${path}`, err);
        hooks.onFailed?.(path);
      }
      done(mesh, err);
      hooks.onSettled?.();
    });
  };
  return l;
}

/**
 * Position a perspective camera along a fixed direction at a distance that fits
 * `object`'s bounding sphere in view, looking at its center. Returns the bbox
 * center (use as the controls/look-at target).
 */
export function fitCameraToObject(
  camera: THREE.PerspectiveCamera,
  object: THREE.Object3D,
  direction: THREE.Vector3,
  fillRatio = 0.85,
): THREE.Vector3 {
  object.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(object);
  const center = new THREE.Vector3();
  const sphere = new THREE.Sphere();
  box.getCenter(center);
  box.getBoundingSphere(sphere);

  const radius = sphere.radius || 1;
  const fov = (camera.fov * Math.PI) / 180;
  const fitDist = radius / Math.sin(fov / 2) / fillRatio;

  const dir = direction.clone().normalize();
  camera.position.copy(center).addScaledVector(dir, fitDist);
  camera.near = Math.max(fitDist - radius * 2, 0.001);
  camera.far = fitDist + radius * 4;
  camera.updateProjectionMatrix();
  camera.lookAt(center);
  return center;
}
