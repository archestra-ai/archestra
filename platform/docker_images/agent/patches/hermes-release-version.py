"""Build release metadata from the verified source tag, not the version upstream committed.

A release tag's committed version is a placeholder (0.0.0 up to 1.0.6) or an
older release (1.0.7 is tagged with 1.0.6), so replace whatever it declares.
Keep the root lock entry in sync without resolving any dependency versions.
"""

import sys
import tomllib
from pathlib import Path

root = Path(sys.argv[1])
version = sys.argv[2]
project = root / "pyproject.toml"
lock = root / "uv.lock"
declared = tomllib.loads(project.read_text())["project"]["version"]
old = f'name = "hermes-agent"\nversion = "{declared}"\n'
if project.read_text().count(old) != 1 or lock.read_text().count(old) != 1:
    sys.exit(f"Hermes version metadata changed; review {Path(__file__).name}")
for path in (project, lock):
    path.write_text(
        path.read_text().replace(old, f'name = "hermes-agent"\nversion = "{version}"\n')
    )
