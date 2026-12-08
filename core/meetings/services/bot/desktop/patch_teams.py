"""Patches to ms-teams.exe that the pinned build needs to run under Wine.

Each patch is a byte pattern that must occur exactly once, so a different Teams build fails loudly
here instead of running with a wrong patch. They are bound to the build they were found in
(26304.1215.5447.8183); a new pinned build needs each one re-located.

usage: patch_teams.py <ms-teams.exe>
"""
import sys

PATCHES = [
    (
        # CustomFrame::Apply: `cmp [options+0x5c], 0; je remove_overlay` becomes an unconditional
        # jump, so the title-bar overlay is never created. The overlay draws the caption buttons
        # with Windows.UI.Composition, which Wine does not have; the window keeps working without
        # it ("TitleBarOverlay not set, returning 0 for title bar height").
        "no title-bar overlay",
        bytes.fromhex("40387a5c0f84ca090000"),
        bytes.fromhex("40387a5ce9cb09000090"),
    ),
]

path = sys.argv[1]
data = bytearray(open(path, "rb").read())
for name, before, after in PATCHES:
    if data.count(after) == 1 and data.count(before) == 0:
        print(f"{name}: already applied")
        continue
    if data.count(before) != 1:
        sys.exit(f"{name}: pattern found {data.count(before)} times, expected 1 - different Teams build?")
    at = data.index(before)
    data[at:at + len(before)] = after
    print(f"{name}: applied at file offset {at:#x}")
open(path, "wb").write(data)
