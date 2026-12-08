"""Add named exports that return a constant to a Wine builtin DLL.

Teams imports Windows functions Wine does not export at all (package-identity queries and the
like); the loader then binds them to a stub that aborts the process when called. This appends a
section holding one `mov eax, value; ret` per export, a rebuilt export table that also lists the
new names, and their strings. The default 0 is ERROR_SUCCESS / S_OK / FALSE / NULL, with the
out-parameters left as the caller initialised them, which for a "how many packages" query means
none. Give a failure code where "it worked" with nothing written would be a lie the caller acts on.

usage: add_export.py <dll> <name>[=<value>] [<name>[=<value>] ...]
"""
import struct
import sys

path = sys.argv[1]
values = {}
for arg in sys.argv[2:]:
    name, _, value = arg.partition("=")
    values[name.encode()] = int(value, 0) if value else 0
data = bytearray(open(path, "rb").read())
pe = struct.unpack_from("<I", data, 0x3C)[0]
section_count = struct.unpack_from("<H", data, pe + 6)[0]
optional = pe + 24
optional_size = struct.unpack_from("<H", data, pe + 20)[0]
section_align, file_align = struct.unpack_from("<II", data, optional + 32)
table = optional + optional_size
sections = [struct.unpack_from("<IIII", data, table + i * 40 + 8) for i in range(section_count)]


def offset(rva):
    for vsize, vaddr, rsize, roff in sections:
        if vaddr <= rva < vaddr + max(vsize, rsize):
            return rva - vaddr + roff
    raise ValueError(hex(rva))


def align(value, to):
    return (value + to - 1) // to * to


first_raw = min(roff for _, _, rsize, roff in sections if rsize)
if table + (section_count + 1) * 40 > first_raw:
    sys.exit("no room for another section header")

export_dir = offset(struct.unpack_from("<I", data, optional + 112)[0])
func_count, name_count, funcs_rva, names_rva, ords_rva = struct.unpack_from("<IIIII", data, export_dir + 20)
funcs = list(struct.unpack_from(f"<{func_count}I", data, offset(funcs_rva)))
name_rvas = struct.unpack_from(f"<{name_count}I", data, offset(names_rva))
ords = struct.unpack_from(f"<{name_count}H", data, offset(ords_rva))


def text(rva):
    at = offset(rva)
    return bytes(data[at:data.index(b"\0", at)])


entries = {text(rva): (rva, ordinal) for rva, ordinal in zip(name_rvas, ords)}
new_names = [name for name in values if name not in entries]
if not new_names:
    sys.exit("already exported")

section_rva = align(max(vaddr + max(vsize, 1) for vsize, vaddr, _, _ in sections), section_align)
blob = bytearray()
for name in new_names:
    funcs.append(section_rva + len(blob))
    blob += b"\xb8" + struct.pack("<I", values[name]) + b"\xc3\xcc\xcc"
for index, name in enumerate(new_names, start=func_count):
    entries[name] = (section_rva + len(blob), index)
    blob += name + b"\0"
blob += b"\0" * (-len(blob) % 4)
# The loader binary-searches names, so they stay in byte order.
ordered = sorted(entries.items())
funcs_at = len(blob)
blob += struct.pack(f"<{len(funcs)}I", *funcs)
names_at = len(blob)
blob += struct.pack(f"<{len(ordered)}I", *(rva for _, (rva, _) in ordered))
ords_at = len(blob)
blob += struct.pack(f"<{len(ordered)}H", *(ordinal for _, (_, ordinal) in ordered))

raw_at = align(len(data), file_align)
raw_size = align(len(blob), file_align)
data += b"\0" * (raw_at - len(data)) + blob + b"\0" * (raw_size - len(blob))
header = struct.pack("<8sIIIIIIHHI", b".spike", len(blob), section_rva, raw_size, raw_at, 0, 0, 0, 0, 0x60000020)
data[table + section_count * 40:table + (section_count + 1) * 40] = header
struct.pack_into("<H", data, pe + 6, section_count + 1)
struct.pack_into("<I", data, optional + 56, align(section_rva + len(blob), section_align))
struct.pack_into("<IIIII", data, export_dir + 20, len(funcs), len(ordered),
                 section_rva + funcs_at, section_rva + names_at, section_rva + ords_at)
open(path, "wb").write(data)
for name in new_names:
    print(f"added {name.decode()} -> returns {values[name]:#x}")
