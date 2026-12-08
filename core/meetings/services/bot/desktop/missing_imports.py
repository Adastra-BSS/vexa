"""List named imports of the Teams binaries that the Wine builtin of the same DLL does not export.

Each one is a call that aborts the process if Teams ever makes it. API-set DLLs (api-ms-*, ext-ms-*)
are skipped: Wine resolves them through its own schema, so a file comparison says nothing.

usage: missing_imports.py <teams-dir> <wine-dll-dir>
"""
import glob
import os
import struct
import sys

teams_dir, wine_dir = sys.argv[1], sys.argv[2]


class Image:
    def __init__(self, path):
        self.data = open(path, "rb").read()
        d = self.data
        pe = struct.unpack_from("<I", d, 0x3C)[0]
        self.optional = pe + 24
        if struct.unpack_from("<H", d, self.optional)[0] != 0x20B:
            raise ValueError("not PE32+")
        count = struct.unpack_from("<H", d, pe + 6)[0]
        table = self.optional + struct.unpack_from("<H", d, pe + 20)[0]
        self.sections = [struct.unpack_from("<IIII", d, table + i * 40 + 8) for i in range(count)]

    def offset(self, rva):
        for vsize, vaddr, rsize, roff in self.sections:
            if vaddr <= rva < vaddr + max(vsize, rsize):
                return rva - vaddr + roff
        raise ValueError(hex(rva))

    def text(self, rva):
        at = self.offset(rva)
        return self.data[at:self.data.index(b"\0", at)].decode()

    def directory(self, index):
        return struct.unpack_from("<II", self.data, self.optional + 112 + 8 * index)

    def exports(self):
        rva, _ = self.directory(0)
        if not rva:
            return set()
        at = self.offset(rva)
        count, names = struct.unpack_from("<I", self.data, at + 24)[0], struct.unpack_from("<I", self.data, at + 32)[0]
        return {self.text(struct.unpack_from("<I", self.data, self.offset(names) + 4 * i)[0]) for i in range(count)}

    def _thunks(self, lookup):
        i = 0
        while True:
            value = struct.unpack_from("<Q", self.data, self.offset(lookup) + 8 * i)[0]
            if not value:
                return
            if not value >> 63:
                yield self.text((value & 0x7FFFFFFF) + 2)
            i += 1

    def imports(self):
        rva, _ = self.directory(1)
        at = self.offset(rva) if rva else None
        while at:
            lookup, _, _, name, iat = struct.unpack_from("<IIIII", self.data, at)
            if not name:
                break
            yield self.text(name).lower(), list(self._thunks(lookup or iat))
            at += 20
        rva, _ = self.directory(13)
        at = self.offset(rva) if rva else None
        while at:
            _, name, _, _, lookup, _, _, _ = struct.unpack_from("<8I", self.data, at)
            if not name:
                break
            yield self.text(name).lower(), list(self._thunks(lookup))
            at += 32


exports = {}
missing = {}
for path in sorted(glob.glob(os.path.join(teams_dir, "*.exe")) + glob.glob(os.path.join(teams_dir, "*.dll"))):
    try:
        image = Image(path)
    except (ValueError, struct.error):
        continue
    for dll, names in image.imports():
        if dll.startswith(("api-ms-", "ext-ms-")) or os.path.exists(os.path.join(teams_dir, dll)):
            continue
        if dll not in exports:
            builtin = os.path.join(wine_dir, dll)
            exports[dll] = Image(builtin).exports() if os.path.exists(builtin) else None
        if exports[dll] is None:
            missing.setdefault((dll, "<no such Wine DLL>"), set()).add(os.path.basename(path))
            continue
        for name in names:
            if name not in exports[dll]:
                missing.setdefault((dll, name), set()).add(os.path.basename(path))
for (dll, name), users in sorted(missing.items()):
    print(f"{dll:28} {name:48} {', '.join(sorted(users))}")
