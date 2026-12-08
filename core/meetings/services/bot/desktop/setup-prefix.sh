#!/usr/bin/env bash
# Builds the Wine prefix the desktop bot runs Teams from, at image build time, so a bot pod starts
# Teams without creating anything first. Run as the user the bot runs as: Wine refuses a prefix
# another user owns.
#   setup-prefix.sh <MSTeams-x64.msix> <Microsoft.WebView2.FixedVersionRuntime.<version>.x64.cab>
set -euo pipefail
MSIX=$1
WV2_CAB=$2
HERE=$(dirname "$0")

# mscoree and mshtml off: otherwise wineboot waits on a Mono/Gecko install dialog nobody can click.
# Teams needs neither.
WINEDLLOVERRIDES="mscoree,mshtml=" wineboot -i
wineserver -w

reg() { wine reg add "$@" /f >/dev/null; }
reg 'HKCU\Software\Wine' /v Version /d win10
# WebView2's compositor needs DirectComposition on Windows 10, which Wine does not implement (GPU
# process crash loop, nothing painted). Told it runs on Windows 8 it presents through GDI.
reg 'HKCU\Software\Wine\AppDefaults\msedgewebview2.exe' /v Version /d win8
# The policy key is the one place WebView2 takes extra browser arguments from when the host app sets
# its own. The DevTools port is how the bot drives the page; it listens on loopback only.
reg 'HKLM\Software\Policies\Microsoft\Edge\WebView2\AdditionalBrowserArguments' /v '*' \
  /d "--disable-gpu --disable-direct-composition --remote-debugging-port=${TEAMS_DEVTOOLS_PORT:-9222} --remote-allow-origins=*"
reg 'HKCU\Software\Wine\Drivers' /v Audio /d pulse

# WinRT classes Wine lacks and Teams cannot start without, served by the answer-no component.
cp "$HERE/nullwinrt.dll" "$WINEPREFIX/drive_c/windows/system32/nullwinrt.dll"
for class in Windows.System.Profile.WindowsIntegrityPolicy; do
  reg "HKLM\\Software\\Microsoft\\WindowsRuntime\\ActivatableClassId\\$class" /v DllPath /d 'C:\windows\system32\nullwinrt.dll'
done

# WebView2 goes where an Evergreen install would be, registered the way its installer does it:
# Teams asks the WebView2 loader for the installed runtime and ignores the fixed-folder override.
WV2_VERSION=$(basename "$WV2_CAB" | sed -E 's/.*FixedVersionRuntime\.([0-9.]+)\.x64\.cab/\1/')
WV2_APP="$WINEPREFIX/drive_c/Program Files (x86)/Microsoft/EdgeWebView/Application"
mkdir -p "$WV2_APP" "$WINEPREFIX/drive_c/webview2"
cabextract -q -d "$WINEPREFIX/drive_c/webview2" "$WV2_CAB"
mv "$WINEPREFIX"/drive_c/webview2/*/ "$WV2_APP/$WV2_VERSION"
rmdir "$WINEPREFIX/drive_c/webview2"
for root in 'HKLM\Software\WOW6432Node' 'HKLM\Software'; do
  reg "$root\\Microsoft\\EdgeUpdate\\ClientState\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" \
    /v EBWebView /d "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application\\$WV2_VERSION"
  reg "$root\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" /v pv /d "$WV2_VERSION"
done

# Teams runs as an unzipped MSIX: without package identity its self-updater refuses to start
# ("Failed to launch the updater. Not running packaged"), so the build cannot change by itself.
mkdir -p "$WINEPREFIX/drive_c/teams"
unzip -q -o "$MSIX" -d "$WINEPREFIX/drive_c/teams"
python3 "$HERE/patch_teams.py" "$WINEPREFIX/drive_c/teams/ms-teams.exe"
# Teams' codec library imports MFCreateSensorGroup from a DLL Wine does not have; without it the
# whole media engine fails to load. The stub reports "not implemented": no camera sensor groups.
cp "$HERE/mfsensorgroup.dll" "$WINEPREFIX/drive_c/teams/mfsensorgroup.dll"
wineserver -w
