/**
 * Optimized-mesh swap-in. The backend serves pre-converted binary glTF (.glb)
 * meshes at /meshes-opt (generated offline by backend/scripts/optimize_meshes.py)
 * for the oversized COLLADA (.dae) visual meshes that otherwise blow the 5 MiB
 * cap and load slowly. A manifest lists which originals have a GLB; when one
 * does, we load the (welded, optionally Draco-compressed) GLB instead.
 *
 * Everything degrades gracefully: no manifest, or a mesh not in it, means the
 * original .dae loads through urdf-loader's default path exactly as before.
 */
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";

const OPT_BASE = "/meshes-opt";

// original "<pkg>/<rel>.dae"  ->  optimized "<pkg>/<rel>.glb"
let manifest: Map<string, string> | null = null;
let manifestPromise: Promise<Map<string, string>> | null = null;

/** Fetch the optimized-mesh manifest once; cached for the session. Never
 *  rejects -- a missing/invalid manifest yields an empty map (no swaps). */
export function loadManifest(): Promise<Map<string, string>> {
  if (manifestPromise) return manifestPromise;
  manifestPromise = fetch(`${OPT_BASE}/manifest.json`)
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      manifest = new Map<string, string>(
        j && j.meshes ? Object.entries(j.meshes as Record<string, string>) : [],
      );
      return manifest;
    })
    .catch(() => (manifest = new Map<string, string>()));
  return manifestPromise;
}

let gltfLoader: GLTFLoader | null = null;

/** Shared GLTFLoader with a Draco decoder (bundled under /draco/). */
export function getGltfLoader(): GLTFLoader {
  if (gltfLoader) return gltfLoader;
  const draco = new DRACOLoader();
  // Decoder files copied from three/examples/jsm/libs/draco/ into public/draco/.
  draco.setDecoderPath("/draco/");
  const loader = new GLTFLoader();
  loader.setDRACOLoader(draco);
  gltfLoader = loader;
  return loader;
}

/**
 * Given a resolved mesh URL ("/meshes/<pkg>/<rel>"), return the optimized GLB
 * URL if the manifest has one, else null. Call after loadManifest() resolves.
 */
export function optGlbUrl(meshUrl: string): string | null {
  if (!manifest) return null;
  const m = meshUrl.match(/^\/meshes\/(.+)$/);
  if (!m) return null;
  const glbRel = manifest.get(m[1]);
  return glbRel ? `${OPT_BASE}/${glbRel}` : null;
}
