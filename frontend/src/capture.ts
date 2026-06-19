/**
 * Headless capture page. Renders one catalog robot on a transparent background
 * and signals readiness via `window.__capture`, so a Puppeteer driver can
 * screenshot the canvas. Not part of the React app — loaded standalone via
 * capture.html?robot=ID&size=1024&seed=N&pose=random|home.
 *
 * Reuses the same URDF loading, posing, and material/lighting setup as the
 * in-app Viewer3D (via robotScene.ts), minus the grid/fog/background, so the
 * exported images match what users see in the viewer.
 */
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { meshNameFromUrl } from "./meshError";
import {
  fitCameraToObject,
  hashString,
  makeUrdfLoader,
  movableJoints,
  mulberry32,
  randomizeNonCollidingPose,
} from "./robotScene";

interface CaptureState {
  status: "loading" | "ready" | "error";
  error?: string;
  meshErrors: string[];
  robot: string;
}

declare global {
  interface Window {
    __capture: CaptureState;
  }
}

const params = new URLSearchParams(location.search);
const robotId = params.get("robot") ?? "";
const size = Math.max(16, Number(params.get("size") ?? 1024) || 1024);
const seedParam = params.get("seed");
const poseMode = (params.get("pose") ?? "random").toLowerCase();

window.__capture = { status: "loading", meshErrors: [], robot: robotId };

function fail(msg: string): void {
  console.error("capture:", msg);
  window.__capture = { ...window.__capture, status: "error", error: msg };
}

/** Per-robot RNG: deterministic when a seed is given, random otherwise. */
function makeRng(): () => number {
  if (seedParam === null) return Math.random;
  const seed = (hashString(robotId) ^ (Number(seedParam) >>> 0)) >>> 0;
  return mulberry32(seed);
}

interface UrdfResponse {
  urdf_xml: string;
  mesh_base: string;
  error?: string;
}

async function main(): Promise<void> {
  if (!robotId) return fail("missing ?robot= param");
  let data: UrdfResponse;
  try {
    const resp = await fetch(`/api/robots/${encodeURIComponent(robotId)}/urdf`);
    if (!resp.ok) throw new Error(`urdf fetch failed: ${resp.status}`);
    data = (await resp.json()) as UrdfResponse;
  } catch (e) {
    return fail(`urdf fetch: ${String(e)}`);
  }
  if (data.error) return fail(data.error);
  if (!data.urdf_xml) return fail("empty urdf");
  render(data.urdf_xml, data.mesh_base);
}

function render(urdfXml: string, meshBase: string): void {
  const scene = new THREE.Scene();
  scene.background = null; // transparent

  // Same lighting + IBL as Viewer3D so materials read identically.
  scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x3a3320, 2.0));
  scene.add(new THREE.AmbientLight(0xffffff, 0.85));
  const key = new THREE.DirectionalLight(0xffffff, 2.8);
  key.position.set(2.5, 3.5, 2);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xffe6c4, 1.2);
  fill.position.set(-2.5, 1.5, -1.5);
  scene.add(fill);
  const rim = new THREE.DirectionalLight(0xcfe0ff, 0.7);
  rim.position.set(-1, 2, -3);
  scene.add(rim);
  const under = new THREE.DirectionalLight(0xffffff, 0.4);
  under.position.set(0, -3, 0.5);
  scene.add(under);

  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 100);

  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true, // transparent backbuffer
    preserveDrawingBuffer: true, // required so screenshots capture the frame
  });
  renderer.setPixelRatio(1); // exact pixel size; Puppeteer sets the DPR
  renderer.setSize(size, size);
  renderer.setClearColor(0x000000, 0); // fully transparent clear
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.5;
  renderer.domElement.id = "capture-canvas";
  document.body.appendChild(renderer.domElement);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envMap = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envMap;

  // Group rotated Z-up -> Y-up, matching Viewer3D's coordinate convention.
  const assembly = new THREE.Group();
  assembly.rotation.x = -Math.PI / 2;
  assembly.visible = false;
  scene.add(assembly);

  let pending = 0;
  let parseDone = false;
  let revealed = false;
  const failed: string[] = [];

  const loader = makeUrdfLoader(meshBase, false, {
    onPending: () => {
      pending += 1;
    },
    onSettled: () => {
      pending -= 1;
      maybeReveal();
    },
    onFailed: (path) => failed.push(path),
  });

  const robot = loader.parse(urdfXml);
  assembly.add(robot);

  const finish = () => {
    if (revealed) return;
    revealed = true;
    window.clearTimeout(safety);

    // Pose the robot (best-effort, no self-collision) then frame it.
    const joints = movableJoints(robot);
    if (poseMode !== "home") {
      randomizeNonCollidingPose(robot, joints, makeRng());
    }
    assembly.visible = true;

    const dir = new THREE.Vector3(1, 0.65, 1); // fixed 3/4 view
    const target = fitCameraToObject(camera, assembly, dir, 0.82);
    camera.lookAt(target);

    // Render a few frames to settle the framebuffer before capture.
    for (let i = 0; i < 3; i++) renderer.render(scene, camera);

    window.__capture = {
      status: "ready",
      robot: robotId,
      meshErrors: Array.from(new Set(failed.map(meshNameFromUrl))),
    };
  };

  const maybeReveal = () => {
    if (parseDone && pending === 0) finish();
  };

  parseDone = true;
  // Safety net in case a mesh callback never settles.
  const safety = window.setTimeout(finish, 20000);
  maybeReveal();
}

main();
