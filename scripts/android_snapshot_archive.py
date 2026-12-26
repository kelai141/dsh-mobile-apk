"""Bounded tar/XZ transport shared by local and CI snapshot injection."""

from contextlib import contextmanager
import lzma
import os
import tarfile
import tempfile


class SnapshotEntry(tarfile.TarInfo):
    """Use the standard USTAR prefix for long ASCII names when it is lossless."""

    def create_pax_header(self, info, encoding):
        # Python's PAX writer ordinarily emits an extra header and a padded
        # payload for every path over 100 bytes, including node_modules files
        # which fit in USTAR's 155-byte prefix + 100-byte name. Keep PAX for
        # links, non-ASCII names, fractional times and any extra metadata.
        name = info["name"]
        if (self.isfile() and 100 < len(name) <= 256 and name.isascii()
                and not name.startswith("/") and not info["linkname"]
                and len(info["uname"]) <= 32 and len(info["gname"]) <= 32
                and isinstance(info["mtime"], int)
                and (not self.pax_headers or self.pax_headers == {"path": name})):
            try:
                return self.create_ustar_header(info.copy(), "ascii", "strict")
            except ValueError:
                # No component boundary at which the path fits, a long UTF-8
                # owner, or a numeric field outside the classic octal range.
                pass
        return super().create_pax_header(info, encoding)


@contextmanager
def rewriting_snapshot(src, dst, preset):
    """Stream once in each direction. A failed read/write never publishes a partial XZ."""
    part = tempfile.NamedTemporaryFile(dir=os.path.dirname(os.path.abspath(dst)),
                                      prefix=".inject-", suffix=".part", delete=False)
    try:
        with part, lzma.open(src, "rb") as decoded, lzma.open(part, "wb", preset=preset) as encoded:
            with tarfile.open(fileobj=decoded, mode="r|", bufsize=128 * 1024, tarinfo=SnapshotEntry) as tin, \
                    tarfile.open(fileobj=encoded, mode="w", format=tarfile.PAX_FORMAT,
                                 copybufsize=128 * 1024) as tout:
                yield tin, tout
            # The tar end markers may precede the XZ checksum, index and footer.
            # As with a full read, reject a truncated/corrupted XZ tail.
            while decoded.read(128 * 1024):
                pass
        os.replace(part.name, dst)
    finally:
        if os.path.exists(part.name):
            os.unlink(part.name)
