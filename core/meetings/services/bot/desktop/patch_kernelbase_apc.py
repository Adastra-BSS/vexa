"""Make Wine's ReadFileEx/WriteFileEx completion report a partial message read the way Windows does.

Windows hands the completion routine error 0 unless the I/O status is an NT error (0xC...). A read
of a named-pipe message longer than the buffer completes with STATUS_BUFFER_OVERFLOW, a warning, so
the routine sees success and the caller picks ERROR_MORE_DATA up from GetOverlappedResult. Wine
(12.0-rc1) converts every status, so the routine is told ERROR_MORE_DATA; Teams treats that as a
broken pipe and drops the channel to its media engine (SlimCore) on the first message over 4096
bytes, which leaves a meeting join at "Connecting...".

This rewrites kernelbase's read_write_apc in place (it has exactly 48 bytes) to call
RtlNtStatusToDosError only for NT errors.

The same holds for the call itself: when the message is already waiting, NtReadFile returns
STATUS_BUFFER_OVERFLOW at once, and Windows' ReadFileEx still returns TRUE (the completion is
queued), while Wine's returns FALSE with ERROR_MORE_DATA. ReadFileEx and WriteFileEx are changed to
fail only on NT errors.

usage: patch_kernelbase_apc.py <kernelbase.dll>
"""
import struct
import sys

path = sys.argv[1]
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


def export(name):
    at = offset(struct.unpack_from("<I", data, optional + 112)[0])
    count, funcs, names, ords = struct.unpack_from("<IIII", data, at + 24)
    for i in range(count):
        text = offset(struct.unpack_from("<I", data, offset(names) + 4 * i)[0])
        if data[text:data.index(b"\0", text)] == name:
            return struct.unpack_from("<I", data, offset(funcs) + 4 * struct.unpack_from("<H", data, offset(ords) + 2 * i)[0])[0]
    sys.exit(f"{name.decode()} is not exported")


# ReadFileEx passes the routine to NtReadFile with `lea r8, [rip + read_write_apc]`.
read_file_ex = export(b"ReadFileEx")
apc = None
for rva in range(read_file_ex, read_file_ex + 0x100):
    at = offset(rva)
    if data[at:at + 3] == b"\x4c\x8d\x05":
        apc = rva + 7 + struct.unpack_from("<i", data, at + 3)[0]
        break
if apc is None:
    sys.exit("ReadFileEx does not load a completion routine the expected way")

at = offset(apc)
body = bytes(data[at:at + 48])
if body[:1] == b"\x53" and body[1:5] == b"\x48\x83\xec\x20":
    print("read_write_apc: already patched")
else:
    call = body.find(b"\xff\x15")
    if call < 0 or not body.endswith(b"\x48\xff\xe0\x90\x90\x90\x90"):
        sys.exit("read_write_apc does not look like the 48-byte routine this patch replaces")
    status_to_error = apc + call + 6 + struct.unpack_from("<i", body, call + 2)[0]

    code = bytearray()
    code += b"\x53"                              # push rbx
    code += b"\x48\x83\xec\x20"                  # sub rsp, 0x20
    code += b"\x48\x89\x4c\x24\x30"              # mov [rsp+0x30], rcx   routine, kept in our shadow space
    code += b"\x48\x89\xd3"                      # mov rbx, rdx          IO_STATUS_BLOCK
    code += b"\x8b\x0a"                          # mov ecx, [rdx]        status
    code += b"\x31\xc0"                          # xor eax, eax
    code += b"\x81\xf9\x00\x00\x00\xc0"          # cmp ecx, 0xC0000000
    code += b"\x72\x06"                          # jb +6                 not an NT error: report 0
    code += b"\xff\x15" + struct.pack("<i", status_to_error - (apc + len(code) + 6))  # call RtlNtStatusToDosError
    code += b"\x89\xc1"                          # mov ecx, eax
    code += b"\x8b\x53\x08"                      # mov edx, [rbx+8]      bytes transferred
    code += b"\x49\x89\xd8"                      # mov r8, rbx
    code += b"\x48\x83\xc4\x20"                  # add rsp, 0x20
    code += b"\x5b"                              # pop rbx
    code += b"\xff\x64\x24\x08"                  # jmp [rsp+8]           tail-call the routine
    assert len(code) == 48, len(code)
    data[at:at + 48] = code
    print(f"read_write_apc at rva {apc:#x}: partial reads now complete with error 0")

# After NtReadFile/NtWriteFile: `eax = 1; cmp ebx, STATUS_PENDING; je done; test ebx, ebx; jne fail;
# eax = (ebx == 0)`. The last three become `cmp ebx, 0xC0000000; jae fail`, leaving eax = 1.
HEAD = b"\x81\xfb\x03\x01\x00\x00\x74\x0f"
for name in (b"ReadFileEx", b"WriteFileEx"):
    start = offset(export(name))
    at = data.find(HEAD, start, start + 0x100)
    if at < 0:
        sys.exit(f"{name.decode()} does not check its status the expected way")
    at += len(HEAD)
    if data[at:at + 2] == b"\x81\xfb":
        print(f"{name.decode()}: already patched")
        continue
    if data[at:at + 4] != b"\x85\xdb\x0f\x85" or data[at + 8:at + 15] != b"\x31\xc0\x85\xdb\x0f\x94\xc0":
        sys.exit(f"{name.decode()} does not check its status the expected way")
    fail = at + 8 + struct.unpack_from("<i", data, at + 4)[0]
    data[at:at + 15] = b"\x81\xfb\x00\x00\x00\xc0\x0f\x83" + struct.pack("<i", fail - (at + 12)) + b"\x90\x90\x90"
    print(f"{name.decode()}: a warning status is no longer a failure")
open(path, "wb").write(data)
