# desktop - the Teams desktop client for the bot

What `Dockerfile.desktop` adds to the bot so a Teams bot can join through the Teams desktop app
(`BOT_TEAMS_CLIENT=desktop`, see `src/desktop-teams.ts`) instead of the bot's own Chromium.

The desktop app is the Teams web app inside WebView2, served from the package, with Microsoft's
native media engine for calls. It runs under Wine on Linux. Pinned in the image, it changes only
when the image does: run unpackaged, its self-updater refuses to start. Microsoft blocks desktop
clients older than about 90 days, so a pin has to be renewed inside that window.

| File | Role |
|---|---|
| `setup-prefix.sh` | Builds the Wine prefix at image build time: Windows version, WebView2 policy arguments (no GPU, no DirectComposition, the DevTools port), WebView2 registered as an Evergreen install, Teams unzipped and patched. |
| `patch_shlwapi.py`, `patch_return_zero.py`, `add_export.py`, `patch_kernelbase_apc.py` | Binary fixes to Wine's builtin DLLs. Each file's header says what Teams trips on. |
| `nullwinrt.c` | A WinRT component that answers "not available", for classes Wine lacks (`WindowsIntegrityPolicy`); also the base of the `mfsensorgroup.dll` stub. |
| `patch_teams.py` | The one change to `ms-teams.exe`: no title-bar overlay (needs `Windows.UI.Composition`). |
| `missing_imports.py` | Diagnostic for a re-pin: the Windows imports of a Teams build that Wine does not export. |
| `entrypoint-desktop.sh` | The bot's entrypoint, run as the non-root user Wine wants. |

## Bound to builds

Every fix is bound to Wine `12.0~rc1~noble-1` and Teams `26304.1215.5447.8183`. The patch scripts
locate their targets structurally and refuse anything unexpected, so a different build fails at
image build time, not in a meeting. The jammy build of the same Wine version already fails
`patch_kernelbase_apc.py`, which is why this image is Ubuntu 24.04 rather than the bot's base.

## Re-pinning Teams

1. Set the `TEAMS_` and `WV2_` build arguments in `Dockerfile.desktop` (version, URL, SHA-256).
2. Build. If `patch_teams.py` fails, re-locate its byte pattern in the new `ms-teams.exe`.
3. Run `missing_imports.py` against the new build; add any new export with `add_export.py`.
4. Prove a join on a real cluster node: under amd64 emulation on Apple Silicon WebView2 never starts.
