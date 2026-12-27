#!/usr/bin/env python3
"""Read the single pinned Harness identity from scripts/contract.json."""
from __future__ import annotations

import json
import pathlib
import os
import re
from typing import NamedTuple

CONTRACT_PATH = pathlib.Path(__file__).resolve().parents[1] / "contract.json"
_COMMIT = re.compile(r"^[0-9a-f]{40}$")
_VERSION = re.compile(r"^\d+\.\d+\.\d+-rc\.\d+$")
_PACKAGE_MANAGER = re.compile(r"^pnpm@\d+\.\d+\.\d+$")


PIN_PATH = pathlib.Path(__file__).with_name("harness-040rc1.json")
CURRENT_VERSION = json.loads(PIN_PATH.read_bytes())["version"]


def candidate_lock(version: str | None) -> dict:
    """Resolve the one buildable pin. Historical records cannot select a build."""
    lock = json.loads(PIN_PATH.read_bytes())
    if version is not None and version != lock["version"]:
        raise ValueError("unsupported candidate")
    read_harness_identity()
    return lock


def framework_packages(lock: dict) -> dict[str, str]:
    """Runtime packages that must match the same upstream Cordis checkout."""
    return {
        **{"@deepseek-ai/" + name: version for name, version in lock["framework"].items()},
        **{name: version for name, version in lock["components"].items()
           if name.startswith("@deepseek-ai/cordis-plugin-")},
        "@deepseek-ai/cosmokit": lock["vendor"]["@deepseek-ai/cosmokit"],
    }


class HarnessIdentity(NamedTuple):
    commit: str
    version: str
    package_manager: str
    engines_node: str


def read_harness_identity(contract_path: pathlib.Path | None = None) -> HarnessIdentity:
    contract = json.loads(
        pathlib.Path(contract_path or CONTRACT_PATH).read_text(encoding="utf-8")
    )
    upstream = contract.get("upstream") or {}
    commit = upstream.get("commit")
    version = contract.get("baseline")
    package_manager = upstream.get("packageManager")
    engines_node = upstream.get("enginesNode")
    if not isinstance(commit, str) or not _COMMIT.fullmatch(commit):
        raise ValueError("contract.upstream.commit must be a full lowercase Git commit")
    if not isinstance(version, str) or not _VERSION.fullmatch(version):
        raise ValueError("contract.baseline must be an exact -rc release version")
    if upstream.get("rootVersion") != version:
        raise ValueError(
            f"contract baseline {version} disagrees with upstream.rootVersion "
            f"{upstream.get('rootVersion')}"
        )
    if not isinstance(package_manager, str) or not _PACKAGE_MANAGER.fullmatch(package_manager):
        raise ValueError("contract.upstream.packageManager must be an exact pnpm version")
    if not isinstance(engines_node, str) or not engines_node.strip():
        raise ValueError("contract.upstream.enginesNode must be declared")
    identity = HarnessIdentity(commit, version, package_manager, engines_node)
    if contract_path is None:
        pin = json.loads(PIN_PATH.read_bytes())
        if (identity != HarnessIdentity(pin["commit"], pin["version"], pin["packageManager"], pin["enginesNode"])
                or os.environ.get("DSH_CANDIDATE_VERSION", version) != version):
            raise ValueError("contract or build override disagrees with the reviewed Harness pin")
    return identity
