"""Narrow payload trimming for Android snapshots; preserve provider APIs and notices."""

import re

_ROOT = (
    "usr", "lib", "node_modules", "@deepseek-ai", "dsh",
    "node_modules", "@deepseek-ai",
)
_MAC_MACHO = {
    bytes.fromhex(magic) for magic in (
        "feedface", "cefaedfe", "feedfacf", "cffaedfe",
        "cafebabe", "bebafeca", "cafebabf", "bfbafeca",
    )
}
_WIN_DEBUG = b"Microsoft C/C++ MSF 7.00"
HEADER_LIMIT = 4096


def desktop_binary_kind(name):
    """Recognize only the RC2 desktop providers' published native bin layout."""
    parts = name.removeprefix("./").split("/")
    if tuple(parts[:len(_ROOT)]) != _ROOT or any(x in ("", ".", "..") for x in parts):
        return None
    if len(parts) < 12 or parts[8:10] != ["native", "bin"]:
        return None
    package = parts[7]
    if package == "dsh-cua-macos":
        # Other bundled data, license files and source checkouts stay intact.
        platform, *bundle = parts[10:]
        if (
            platform in ("darwin-arm64", "darwin-x64")
            and len(bundle) == 5
            and re.fullmatch("[0-9a-f]{64}", bundle[0])
            and bundle[1] == "DSH Computer Use.app"
            and bundle[2] == "Contents"
            and tuple(bundle[3:]) in (
                ("MacOS", "dsh-cua-native"),
                ("Helpers", "dsh-app-cast-helper"),
            )
        ):
            return "macho"
    if package == "dsh-cua-windows" and parts[10] in ("win-arm64", "win-x64"):
        leaf = parts[-1].lower()
        if leaf.endswith((".dll", ".exe")):
            return "pe"
        if leaf.endswith(".pdb"):
            return "pdb"
    return None


def confirms_desktop_binary(kind, header):
    """Preserve unknown formats even inside a known desktop-only directory."""
    if kind == "macho":
        return header[:4] in _MAC_MACHO
    if kind == "pdb":
        return header.startswith(_WIN_DEBUG) or header.startswith(b"BSJB")
    if kind == "pe" and len(header) >= 64 and header.startswith(b"MZ"):
        offset = int.from_bytes(header[60:64], "little")
        return 64 <= offset <= len(header) - 4 and header[offset:offset + 4] == b"PE\0\0"
    return False
