"""Give Wine's shlwapi.dll a harmless export at ordinal 633.

Teams imports SHLWAPI ordinal 633 (SHGlobalCounterIncrement on Windows) and ignores its result.
Wine's spec has no explicit 633, so its automatic numbering lands a named export there
(PathIsUNCServerW in wine 12.0-rc1) and Teams crashes calling it with a counter id as a string
pointer. This moves that named export to an unused ordinal slot and points 633 at
`xor eax, eax; ret`. When the table has no unused slot it is rebuilt one entry longer in the
zero padding behind the export section.
"""
import struct
import sys

ORDINAL = 633
GADGET = b"\x31\xc0\xc3"

path = sys.argv[1]
data = bytearray(open(path, "rb").read())
pe = struct.unpack_from("<I", data, 0x3C)[0]
section_count = struct.unpack_from("<H", data, pe + 6)[0]
optional = pe + 24
optional_size = struct.unpack_from("<H", data, pe + 20)[0]
sections = []
headers = []
for i in range(section_count):
    base = optional + optional_size + i * 40
    vsize, vaddr, rsize, roff = struct.unpack_from("<IIII", data, base + 8)
    flags = struct.unpack_from("<I", data, base + 36)[0]
    sections.append((vsize, vaddr, rsize, roff, flags))
    headers.append(base)


def offset(rva):
    for vsize, vaddr, rsize, roff, _ in sections:
        if vaddr <= rva < vaddr + max(vsize, rsize):
            return rva - vaddr + roff
    raise ValueError(hex(rva))


export_dir = offset(struct.unpack_from("<I", data, optional + 112)[0])
ordinal_base, func_count, name_count, funcs_rva, names_rva, name_ords_rva = struct.unpack_from("<IIIIII", data, export_dir + 16)
funcs, name_ords = offset(funcs_rva), offset(name_ords_rva)
slot = ORDINAL - ordinal_base
if not 0 <= slot < func_count:
    sys.exit(f"ordinal {ORDINAL} outside the export table ({ordinal_base}..{ordinal_base + func_count - 1})")

gadget_rva = None
for vsize, vaddr, rsize, roff, flags in sections:
    if flags & 0x20000000:
        hit = data.find(GADGET, roff, roff + rsize)
        if hit >= 0:
            gadget_rva = hit - roff + vaddr
            break
if gadget_rva is None:
    sys.exit("no xor eax,eax; ret in an executable section")

occupant = struct.unpack_from("<I", data, funcs + 4 * slot)[0]
named = [i for i in range(name_count) if struct.unpack_from("<H", data, name_ords + 2 * i)[0] == slot]
if occupant and named:
    free = next((i for i in range(func_count) if struct.unpack_from("<I", data, funcs + 4 * i)[0] == 0), None)
    if free is None:
        index = next(i for i, sec in enumerate(sections) if sec[1] <= funcs_rva < sec[1] + sec[2])
        vsize, vaddr, rsize, roff, _ = sections[index]
        start = (vsize + 3) & ~3
        size = 4 * (func_count + 1)
        if start + size > rsize or any(data[roff + start:roff + start + size]):
            sys.exit("no room behind the export section for a longer table")
        data[roff + start:roff + start + 4 * func_count] = data[funcs:funcs + 4 * func_count]
        struct.pack_into("<I", data, headers[index] + 8, start + size)
        struct.pack_into("<I", data, export_dir + 20, func_count + 1)
        struct.pack_into("<I", data, export_dir + 28, vaddr + start)
        funcs, free = roff + start, func_count
    struct.pack_into("<I", data, funcs + 4 * free, occupant)
    for i in named:
        struct.pack_into("<H", data, name_ords + 2 * i, free)
    print(f"moved the named export at ordinal {ORDINAL} to ordinal {ordinal_base + free}")
struct.pack_into("<I", data, funcs + 4 * slot, gadget_rva)
open(path, "wb").write(data)
print(f"ordinal {ORDINAL} -> rva {gadget_rva:#x} (returns 0)")
