import os
from pathlib import Path

import pytest

# This app is vendored as a submodule at <superproject>/deps/app-robot-description-setup-assistant.
# backend/tests/conftest.py -> superproject root is 4 levels up; the catalog
# YAML lives in the parent robot-description-setup-assistant repo.
REPO_ROOT = Path(__file__).resolve().parents[4]
# Canonical multi-file catalog (directory of *.yml). RobotCatalog.from_file
# detects a directory and merges every file under it.
ROBOTS_YAML = (
    REPO_ROOT
    / "robot_description_setup_assistant"
    / "config"
    / "catalog"
)

# Ensure the module-level `app = create_app()` in rdsa_web.app can locate the
# catalog at import time without requiring an installed ROS package.
os.environ.setdefault("RDSA_ROBOTS_YAML", str(ROBOTS_YAML))


@pytest.fixture
def robots_yaml_path() -> Path:
    assert ROBOTS_YAML.exists(), f"missing catalog dir: {ROBOTS_YAML}"
    return ROBOTS_YAML
