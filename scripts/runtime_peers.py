"""Require exact Harness peers in the source and preserve the injected bytes."""
import json
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=1)
def _policy():
    root = Path(__file__).resolve().parent
    contract = json.loads((root / "contract.json").read_text(encoding="utf-8"))
    gaps = json.loads((root / "contract-pin-gaps.json").read_text(encoding="utf-8"))
    if any(g.get("runtimePeers") for g in gaps["gaps"]):
        raise ValueError("runtime peer rewrites are retired; align the source manifest and lock")
    packages = {row["pkg"] for row in contract["inserted"]}
    framework = {"@deepseek-ai/" + name: contract[name] for name in ("cordis", "schemastery")}
    return packages, contract["baseline"], framework


def runtime_manifest(data):
    manifest = json.loads(data)
    packages, baseline, framework = _policy()
    if manifest.get("name") not in packages:
        return data
    for section in ("peerDependencies", "dependencies", "optionalDependencies", "devDependencies"):
        for name, version in manifest.get(section, {}).items():
            wanted = baseline if name == "@deepseek-ai/dsh" or name.startswith("@deepseek-ai/dsh-") else framework.get(name)
            if wanted is not None and version != wanted:
                raise ValueError(f"wrong {section} for {manifest['name']}: expected {name}@{wanted}, got {version}")
    return data
