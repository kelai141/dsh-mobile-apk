"""Apply reviewed peer metadata in memory, never edit a plugin checkout."""
import json
from functools import lru_cache
from pathlib import Path


@lru_cache(maxsize=1)
def _policy():
    root = Path(__file__).resolve().parent
    contract = json.loads((root / "contract.json").read_text(encoding="utf-8"))
    gaps = json.loads((root / "contract-pin-gaps.json").read_text(encoding="utf-8"))
    names = {row["repo"]: row["pkg"] for row in contract["inserted"]}
    return contract["baseline"], {names[g["repo"]]: g for g in gaps["gaps"] if g.get("runtimePeers")}


def runtime_manifest(data):
    manifest = json.loads(data)
    baseline, policy = _policy()
    gap = policy.get(manifest.get("name"))
    if gap is None:
        return data
    peers = manifest["peerDependencies"]
    for name, change in gap["runtimePeers"].items():
        before, after = change["from"], change["to"]
        if (not name.startswith("@deepseek-ai/dsh-") or peers.get(name) != before
                or "peerDependencies:" + name + "@" + before not in gap["accepted"]
                or after != "0.2.2-rc.3 || " + baseline or after == before):
            raise ValueError("unreviewed runtime peer: " + manifest["name"] + " " + name)
        peers[name] = after
    return (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
