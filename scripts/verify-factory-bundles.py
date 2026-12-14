"""Verify the installed factory bundle identities without extracting an APK or tar."""
import hashlib
import json
import lzma
import posixpath
import shutil
import sys
import tarfile
import tempfile
import zipfile
from contextlib import ExitStack

PROFILE = "home/.dsh/profiles/web/package.json"
ROOTS = ("usr/lib/node_modules/@deepseek-ai/dsh/node_modules", "home/.dsh/profiles/web/node_modules")
CHUNK = 1024 * 1024


def require(ok, message):
    if not ok:
        raise ValueError(message)


def safe(path):
    return (isinstance(path, str) and path.strip() and not path.startswith("/")
            and "\\" not in path and "\0" not in path and ".." not in path.split("/"))


def verify(stream, declared, spool):
    # Member order is arbitrary (patches may precede package.json). Retain only
    # candidate packages, never a second, fully decompressed copy of the snapshot.
    prefixes = tuple(root + "/" + name + "/" for root in ROOTS for name in declared)
    for name in declared:
        require(safe(name) and posixpath.normpath(name) == name and name != ".", "unsafe bundle name: " + name)
    files, blocked = {}, set()
    with lzma.open(stream, "rb") as xz, tarfile.open(fileobj=xz, mode="r|", bufsize=CHUNK) as archive:
        for member in archive:
            require(safe(member.name), "unsafe archive path: " + member.name)
            path = posixpath.normpath(member.name)
            if member.isdir():
                continue
            if not member.isfile():
                blocked.add(path)
                continue
            if path != PROFILE and not path.startswith(prefixes):
                continue
            require(path not in files, "duplicate archive member: " + path)
            files[path] = (spool.tell(), member.size)
            with archive.extractfile(member) as src:
                shutil.copyfileobj(src, spool, CHUNK)
        while xz.read(CHUNK):
            pass  # Validate the XZ footer, including trailing padding after TAR EOF.

    def locate(path):
        part = path
        while part:
            require(part not in blocked, "archive link or non-regular member: " + part)
            part = posixpath.dirname(part)
        if path not in files:
            return None
        offset, size = files[path]
        spool.seek(offset)
        return size

    def metadata(path):
        size = locate(path)
        require(size is not None, "missing " + path)
        return json.loads(spool.read(size).decode("utf-8"))

    profile = metadata(PROFILE)
    selected = profile.get("dsh", {}).get("profile", {}).get("bundles")
    require(isinstance(selected, list) and selected and all(map(safe, selected)), "invalid dsh.profile.bundles")
    require(profile.get("dsh.profile.bundles", selected) == selected, "conflicting legacy selection")
    require(len(set(selected)) == len(selected), "duplicate profile selection")
    require(set(selected) == set(declared), "factoryBundles inventory differs: " + repr(sorted(set(selected) ^ set(declared))))

    for name in selected:
        # Only an absent install manifest permits a profile fallback. A link,
        # malformed package or wrong identity at the winning path is fatal.
        for root in ROOTS:
            base = root + "/" + name
            package = base + "/package.json"
            if locate(package) is not None:
                break
        pkg = metadata(package)
        require(pkg.get("name") == name, "package name mismatch: " + name)
        require(pkg.get("version") == declared[name]["version"], "version mismatch: " + name)
        patches = pkg.get("dsh", {}).get("bundle", {}).get("patch")
        if isinstance(patches, str):
            patches = [patches]
        require(isinstance(patches, list) and patches, "invalid dsh.bundle.patch: " + name)
        digest = hashlib.sha256(b"DSHBNDL1")
        for rel in patches:
            require(safe(rel) and posixpath.normpath(rel) != ".", "unsafe patch path: " + repr(rel))
            size = locate(base + "/" + posixpath.normpath(rel))
            require(size is not None, "missing bundle patch: " + name + "/" + rel)
            raw = rel.encode("utf-8")
            digest.update(len(raw).to_bytes(4, "big"))
            digest.update(raw)
            digest.update(size.to_bytes(8, "big"))
            while size:
                chunk = spool.read(min(size, CHUNK))
                require(chunk, "truncated patch: " + rel)
                digest.update(chunk)
                size -= len(chunk)
        require(digest.hexdigest() == declared[name]["patchSha256"], "patchSha256 mismatch: " + name)


if __name__ == "__main__":
    try:
        rows = json.load(sys.stdin)
        inventory = {row["name"]: row for row in rows}
        require(inventory and len(inventory) == len(rows), "empty or duplicate factoryBundles")
        with ExitStack() as stack:
            if sys.argv[1] == "apk":
                apk = stack.enter_context(zipfile.ZipFile(sys.argv[2]))
                source = stack.enter_context(apk.open("assets/snapshot.tar.xz"))
            else:
                source = stack.enter_context(open(sys.argv[2], "rb"))
            verify(source, inventory, stack.enter_context(tempfile.SpooledTemporaryFile(max_size=2 * CHUNK)))
    except (ValueError, TypeError, AttributeError, KeyError, EOFError, OSError, tarfile.TarError, lzma.LZMAError, zipfile.BadZipFile) as error:
        sys.exit("factoryBundles: " + str(error))
