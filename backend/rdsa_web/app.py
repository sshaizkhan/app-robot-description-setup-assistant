"""FastAPI application factory and routes."""
from __future__ import annotations

import asyncio
import logging
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

from .catalog import RobotCatalog
from .catalog_client import CatalogServiceUnavailable, MeshTooLarge
from .models import CategoryInfo, RobotConfig, RobotFilter
from .package_gen import build_package_zip, package_name
from .ros_bridge import JointStateRelay


class _QuietPathsFilter(logging.Filter):
    """Drop uvicorn access-log lines for chatty static routes (one GET per mesh).

    Opening a robot fetches ~14 meshes; logging each just buries the API calls.
    Set RDSA_LOG_MESHES=1 to keep them.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        # uvicorn.access args: (client, method, path, http_version, status)
        if isinstance(args, tuple) and len(args) >= 3 and isinstance(args[2], str):
            path = args[2]
            if (
                path.startswith("/meshes/")
                or path.startswith("/meshes-opt/")
                or path.endswith("/image")
            ):
                return False
        return True


if os.environ.get("RDSA_LOG_MESHES") != "1":
    logging.getLogger("uvicorn.access").addFilter(_QuietPathsFilter())


def _default_catalog() -> RobotCatalog:
    """Locate robots.yaml: env override first, then the installed package."""
    override = os.environ.get("RDSA_ROBOTS_YAML")
    if override:
        return RobotCatalog.from_file(Path(override))
    from ament_index_python.packages import get_package_share_directory

    share = Path(get_package_share_directory("robot_description_setup_assistant"))
    # Prefer the multi-file catalog directory (arms + end-effectors + bases);
    # fall back to the legacy single file. Mirrors the C++ default_catalog().
    catalog_dir = share / "config" / "catalog"
    if catalog_dir.is_dir():
        return RobotCatalog.from_file(catalog_dir)
    return RobotCatalog.from_file(share / "config" / "robots.yaml")


def _make_catalog():
    """C++ service-backed catalog when RDSA_CATALOG_BACKEND=cpp, else YAML."""
    if os.environ.get("RDSA_CATALOG_BACKEND") == "cpp":
        from .catalog_client import CppCatalog

        return CppCatalog()
    return _default_catalog()


def _default_mesh_opt_dir() -> Path:
    """Where optimized GLBs live: env override, else <repo>/meshes-opt.

    Mirrors backend/scripts/optimize_meshes.py's default so the converter and
    the server agree without configuration.
        this file: deps/app-.../backend/rdsa_web/app.py
        parents:   [0]rdsa_web [1]backend [2]app-... [3]deps [4]<repo root>
    """
    override = os.environ.get("RDSA_MESH_OPT_DIR")
    if override:
        return Path(override)
    return Path(__file__).resolve().parents[4] / "meshes-opt"


def create_app(catalog=None, relay=None, frontend_dist=None) -> FastAPI:
    app = FastAPI(title="RDSA Web", version="0.1.0")
    # Compress text-heavy responses (URDF XML, JSON, any remaining .dae/.stl).
    # Skips already-compact binaries below the threshold.
    app.add_middleware(GZipMiddleware, minimum_size=1024)
    catalog = catalog or _make_catalog()
    relay = relay if relay is not None else JointStateRelay()
    frontend_dist = frontend_dist or os.environ.get("RDSA_FRONTEND_DIST")
    mesh_opt_dir = _default_mesh_opt_dir().resolve()

    @app.get("/api/health")
    def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/api/categories", response_model=list[CategoryInfo])
    def categories() -> list[CategoryInfo]:
        try:
            return catalog.get_categories()
        except CatalogServiceUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))

    @app.get("/api/robots", response_model=list[RobotConfig])
    def robots(
        response: Response,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[RobotConfig]:
        # No `limit` → full list (unchanged default). With `limit`, return a
        # stable page and report the full count via the X-Total-Count header.
        try:
            if limit is None:
                items = catalog.get_all_robots()
                response.headers["X-Total-Count"] = str(len(items))
                return items
            page, total = catalog.get_robots_page(offset, limit)
            response.headers["X-Total-Count"] = str(total)
            return page
        except CatalogServiceUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))

    @app.post("/api/robots/filter", response_model=list[RobotConfig])
    def filter_robots(
        flt: RobotFilter,
        response: Response,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[RobotConfig]:
        try:
            if limit is None:
                items = catalog.filter_robots(flt)
                response.headers["X-Total-Count"] = str(len(items))
                return items
            page, total = catalog.filter_robots_page(flt, offset, limit)
            response.headers["X-Total-Count"] = str(total)
            return page
        except CatalogServiceUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))

    @app.get("/api/robots/{robot_id}", response_model=RobotConfig)
    def robot(robot_id: str) -> RobotConfig:
        found = catalog.get_robot_by_id(robot_id)
        if found is None:
            raise HTTPException(status_code=404, detail=f"unknown robot: {robot_id}")
        return found

    @app.get("/api/robots/{robot_id}/validate")
    def validate(robot_id: str) -> dict:
        try:
            data = catalog.validate(robot_id)
        except CatalogServiceUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        if not data.get("found"):
            raise HTTPException(status_code=404, detail=f"unknown robot: {robot_id}")
        return {"ok": data["ok"], "missing_packages": data["missing_packages"]}

    @app.get("/api/robots/{robot_id}/urdf")
    def robot_urdf(robot_id: str) -> dict:
        # All xacro/package resolution happens in the C++ backend; we relay it.
        try:
            data = catalog.get_urdf(robot_id)
        except CatalogServiceUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        if not data.get("found"):
            raise HTTPException(status_code=404, detail=f"unknown robot: {robot_id}")
        return {
            "urdf_xml": data.get("urdf_xml", ""),
            "mesh_base": "/meshes",
            "missing_packages": data.get("missing_packages", []),
            "error": data.get("error", ""),
        }

    @app.get("/meshes/{pkg}/{rel:path}")
    def mesh(pkg: str, rel: str) -> Response:
        # C++ reads + resolves the file; Python relays the bytes (no filesystem).
        try:
            result = catalog.resolve_mesh(pkg, rel)
        except CatalogServiceUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        except MeshTooLarge as exc:
            raise HTTPException(status_code=413, detail=str(exc))
        if not result:
            raise HTTPException(status_code=404, detail="mesh not found")
        data, media_type = result
        return Response(
            content=data,
            media_type=media_type,
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.get("/meshes-opt/{rel:path}")
    def mesh_opt(rel: str) -> Response:
        # Pre-optimized GLBs (+ manifest.json) generated offline by
        # backend/scripts/optimize_meshes.py. Served straight off disk and
        # uncapped: welded/Draco GLBs are tiny compared to the source COLLADA.
        target = (mesh_opt_dir / rel).resolve()
        if mesh_opt_dir not in target.parents:  # path-traversal guard
            raise HTTPException(status_code=404, detail="not found")
        if not target.is_file():
            raise HTTPException(status_code=404, detail="not found")
        media = {
            ".glb": "model/gltf-binary",
            ".json": "application/json",
        }.get(target.suffix.lower(), "application/octet-stream")
        return Response(
            content=target.read_bytes(),
            media_type=media,
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.get("/api/robots/{robot_id}/image")
    def robot_image(robot_id: str) -> Response:
        found = catalog.get_robot_by_id(robot_id)
        if found is None:
            raise HTTPException(status_code=404, detail=f"unknown robot: {robot_id}")
        try:
            result = (
                catalog.resolve_mesh(
                    "robot_description_setup_assistant", found.image_path
                )
                if found.image_path
                else None
            )
        except CatalogServiceUnavailable as exc:
            raise HTTPException(status_code=503, detail=str(exc))
        except MeshTooLarge as exc:
            raise HTTPException(status_code=413, detail=str(exc))
        if result is None:
            raise HTTPException(status_code=404, detail="image not found")
        data, media_type = result
        return Response(
            content=data,
            media_type=media_type,
            headers={"Cache-Control": "public, max-age=86400"},
        )

    @app.get("/api/robots/{robot_id}/package")
    def robot_package(robot_id: str) -> Response:
        found = catalog.get_robot_by_id(robot_id)
        if found is None:
            raise HTTPException(status_code=404, detail=f"unknown robot: {robot_id}")
        data = build_package_zip(found)
        filename = f"{package_name(found)}.zip"
        return Response(
            content=data,
            media_type="application/zip",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    @app.websocket("/ws/joint_states")
    async def ws_joint_states(ws: WebSocket) -> None:
        await ws.accept()
        try:
            relay.start()
        except Exception as exc:  # ROS unavailable: keep socket alive, no joints
            await ws.send_json({"joints": {}, "error": str(exc)})
        try:
            while True:
                await ws.send_json({"joints": relay.latest()})
                await asyncio.sleep(0.1)
        except WebSocketDisconnect:
            return

    if frontend_dist and Path(frontend_dist).is_dir():
        app.mount("/", StaticFiles(directory=frontend_dist, html=True), name="spa")

    return app


app = create_app()
