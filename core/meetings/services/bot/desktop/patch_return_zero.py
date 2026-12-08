"""Make named exports of a Wine builtin DLL return 0 (S_OK / FALSE / NULL).

Teams treats some optional Windows services as mandatory when the API reports E_NOTIMPL, which is
what Wine's stubs for them return. Overwriting the stub's first bytes with `xor eax, eax; ret`
turns "not implemented" into "done", which is what Teams needs from calls whose effect it never
observes (crash-recovery registration and the like).

usage: patch_return_zero.py <dll> <export> [<export> ...]
"""
import struct
import sys

path, wanted = sys.argv[1], set(sys.argv[2:])
data = bytearray(open(path, "rb").read())
pe = struct.unpack_from("<I", data, 0x3C)[0]
section_count = struct.unpack_from("<H", data, pe + 6)[0]
optional = pe + 24
optional_size = struct.unpack_from("<H", data, pe + 20)[0]
sections = [struct.unpack_from("<IIII", data, optional + optional_size + i * 40 + 8) for i in range(section_count)]


def offset(rva):
    for vsize, vaddr, rsize, roff in sections:
        if vaddr <= rva < vaddr + max(vsize, rsize):
            return rva - vaddr + roff
    raise ValueError(hex(rva))


dir_rva, dir_size = struct.unpack_from("<II", data, optional + 112)
export_dir = offset(dir_rva)
func_count, name_count, funcs_rva, names_rva, name_ords_rva = struct.unpack_from("<IIIII", data, export_dir + 20)
for i in range(name_count):
    name_at = offset(struct.unpack_from("<I", data, offset(names_rva) + 4 * i)[0])
    name = data[name_at:data.index(b"\0", name_at)].decode()
    if name not in wanted:
        continue
    slot = struct.unpack_from("<H", data, offset(name_ords_rva) + 2 * i)[0]
    rva = struct.unpack_from("<I", data, offset(funcs_rva) + 4 * slot)[0]
    if dir_rva <= rva < dir_rva + dir_size:
        target = data[offset(rva):data.index(b"\0", offset(rva))].decode()
        sys.exit(f"{name} is a forwarder to {target}: patch that DLL instead")
    data[offset(rva):offset(rva) + 3] = b"\x31\xc0\xc3"
    wanted.discard(name)
    print(f"{name} -> returns 0")
if wanted:
    sys.exit(f"not exported: {sorted(wanted)}")
open(path, "wb").write(data)
