#!/usr/bin/env python3
"""Convert oversized COLLADA (.dae) robot visual meshes to compact glTF-binary.

Why: vendor visual meshes ship as raw COLLADA XML. FANUC/KUKA links reach
30-116 MiB each, which blows the 5 MiB mesh cap (HTTP 413 in the viewer) and,
for the ones that do load, parses slowly. Welding duplicate vertices (CAD
exports duplicate a vertex per triangle) and re-encoding as binary glTF shrinks
them ~10-50x with no geometry loss, so the web viewer renders every robot fast.

Output: a parallel  <out>/<pkg>/<rel>.glb  tree plus a manifest.json mapping
each original "<pkg>/<rel>.dae" to its optimized "<pkg>/<rel>.glb". The backend
serves this tree at /meshes-opt (uncapped -- the GLBs are tiny) and the frontend
swaps in the GLB whenever the manifest lists it (falling back to the .dae
otherwise), so nothing breaks for meshes that were not converted.

Pipeline per file:
  1. trimesh loads the .dae and merges duplicate vertices (lossless weld).
  2. export to binary glTF (.glb).
  3. if `gltf-transform` is on PATH, Draco-compress in place (lossless) for an
     extra 5-10x. Install once (optional):  npm i -g @gltf-transform/cli

Low-RAM friendly: processes one mesh at a time, skips already-converted files
(unless --force), and --max-input-mb skips the very largest inputs to avoid OOM
while loading them into trimesh.

Usage (run from anywhere; output defaults to <repo>/meshes-opt):
  python3 optimize_meshes.py                       # all *_description(s) pkgs
  python3 optimize_meshes.py --packages fanuc_robot_descriptions kuka_eki ...
  python3 optimize_meshes.py --out /tmp/meshes-opt --max-input-mb 150
  python3 optimize_meshes.py --no-draco            # weld+GLB only, skip Draco

Requires: trimesh (+ a COLLADA backend; `pip install trimesh pycollada`).
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

MiB = 1024 * 1024

# Default output dir: <repo root>/meshes-opt, computed from this file's location
# so it is independent of the current working directory.
#   this file: deps/app-.../backend/scripts/optimize_meshes.py
#   parents:   [0]scripts [1]backend [2]app-... [3]deps [4]<repo root>
REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_OUT = REPO_ROOT / "meshes-opt"


def discover_packages(explicit: list[str] | None) -> dict[str, str]:
    """Map package name -> share directory for the packages to scan.

    With --packages, resolve exactly those. Otherwise auto-pick every ament
    package whose name ends in `_description`/`_descriptions` (the convention
    robot mesh packages follow).
    """
    from ament_index_python.packages import (
        get_package_share_directory,
        get_packages_with_prefixes,
    )

    if explicit:
        out = {}
        for name in explicit:
            try:
                out[name] = get_package_share_directory(name)
            except Exception as exc:  # noqa: BLE001
                print(f"  ! skip {name}: {exc}", file=sys.stderr)
        return out

    names = [
        n
        for n in get_packages_with_prefixes()
        if n.endswith("_description") or n.endswith("_descriptions")
    ]
    # Some names are registered in the ament index without an installed share
    # dir (stale/partial overlays). Resolve quietly and keep only real dirs.
    import warnings

    out = {}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for n in sorted(names):
            try:
                share = get_package_share_directory(n)
            except Exception:  # noqa: BLE001
                continue
            if os.path.isdir(share):
                out[n] = share
    return out


def find_dae(share_dir: Path) -> list[Path]:
    return sorted(p for p in share_dir.rglob("*.dae") if p.is_file())


def have_gltf_transform() -> bool:
    return shutil.which("gltf-transform") is not None


def draco_compress(glb_path: Path) -> bool:
    """Draco-compress a GLB in place via gltf-transform. Returns success."""
    try:
        with tempfile.NamedTemporaryFile(suffix=".glb", delete=False) as tmp:
            tmp_path = Path(tmp.name)
        proc = subprocess.run(
            ["gltf-transform", "draco", str(glb_path), str(tmp_path)],
            capture_output=True,
            text=True,
        )
        if proc.returncode == 0 and tmp_path.stat().st_size > 0:
            shutil.move(str(tmp_path), str(glb_path))
            return True
        print(f"    draco failed ({proc.returncode}): {proc.stderr.strip()[:200]}",
              file=sys.stderr)
        tmp_path.unlink(missing_ok=True)
        return False
    except Exception as exc:  # noqa: BLE001
        print(f"    draco error: {exc}", file=sys.stderr)
        return False


def convert_one(src: Path, dst: Path, use_draco: bool) -> tuple[bool, str]:
    """Convert a single .dae -> .glb (weld + optional Draco). (ok, message)."""
    import trimesh

    try:
        scene = trimesh.load(src, force="scene")
    except Exception as exc:  # noqa: BLE001
        return False, f"load: {exc}"

    # Weld duplicate vertices on every geometry (lossless; collapses the
    # per-triangle vertex duplication typical of CAD COLLADA exports).
    for geom in getattr(scene, "geometry", {}).values():
        merge = getattr(geom, "merge_vertices", None)
        if callable(merge):
            try:
                merge()
            except Exception:  # noqa: BLE001
                pass  # keep going; a weld failure is not fatal

    try:
        data = scene.export(file_type="glb")
    except Exception as exc:  # noqa: BLE001
        return False, f"export: {exc}"

    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_bytes(data)

    if use_draco:
        draco_compress(dst)  # best-effort; welded GLB stands on its own
    return True, "ok"


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--packages", nargs="*", help="package names (default: all "
                    "*_description(s) packages)")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="output dir "
                    f"(default: {DEFAULT_OUT})")
    ap.add_argument("--max-input-mb", type=float, default=0.0,
                    help="skip .dae files larger than this (0 = no limit)")
    ap.add_argument("--force", action="store_true",
                    help="re-convert even if the .glb already exists")
    ap.add_argument("--no-draco", action="store_true",
                    help="skip Draco compression (weld + GLB only)")
    args = ap.parse_args()

    out_dir = Path(args.out).resolve()
    use_draco = not args.no_draco and have_gltf_transform()
    if not args.no_draco and not use_draco:
        print("note: gltf-transform not found -> emitting welded GLB without "
              "Draco. Install for max compression:  npm i -g @gltf-transform/cli")

    pkgs = discover_packages(args.packages)
    if not pkgs:
        print("No packages found.", file=sys.stderr)
        return 1
    print(f"Optimizing meshes from {len(pkgs)} package(s) -> {out_dir} "
          f"(draco={'on' if use_draco else 'off'})")

    # Load any existing manifest so repeated/partial runs accumulate.
    manifest_path = out_dir / "manifest.json"
    meshes: dict[str, str] = {}
    if manifest_path.is_file():
        try:
            meshes = json.loads(manifest_path.read_text()).get("meshes", {})
        except Exception:  # noqa: BLE001
            meshes = {}

    n_ok = n_skip = n_fail = 0
    max_bytes = args.max_input_mb * MiB

    for pkg, share in pkgs.items():
        share_dir = Path(share)
        files = find_dae(share_dir)
        if not files:
            continue
        print(f"\n[{pkg}] {len(files)} .dae under {share_dir}")
        for src in files:
            rel = src.relative_to(share_dir).as_posix()
            key = f"{pkg}/{rel}"
            glb_rel = f"{pkg}/{rel[:-4]}.glb"  # strip .dae
            dst = out_dir / glb_rel

            in_mb = src.stat().st_size / MiB
            if max_bytes and src.stat().st_size > max_bytes:
                print(f"  skip (>{args.max_input_mb} MiB, {in_mb:.0f}) {rel}")
                n_skip += 1
                continue
            if dst.is_file() and not args.force:
                meshes[key] = glb_rel
                n_skip += 1
                continue

            ok, msg = convert_one(src, dst, use_draco)
            if ok:
                out_mb = dst.stat().st_size / MiB
                meshes[key] = glb_rel
                n_ok += 1
                print(f"  ok {rel}  {in_mb:.1f} -> {out_mb:.2f} MiB")
            else:
                n_fail += 1
                print(f"  FAIL {rel}: {msg}", file=sys.stderr)

        # Persist after each package so an interrupted run keeps its progress.
        out_dir.mkdir(parents=True, exist_ok=True)
        manifest_path.write_text(json.dumps(
            {"version": 1, "meshes": meshes}, indent=2))

    print(f"\nDone: {n_ok} converted, {n_skip} skipped, {n_fail} failed. "
          f"Manifest: {manifest_path} ({len(meshes)} entries)")
    return 0 if n_fail == 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
