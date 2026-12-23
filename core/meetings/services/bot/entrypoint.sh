#!/bin/bash
# @vexa/bot entrypoint — bring up the X11 + PulseAudio environment the browser /
# capture / speak path expects, then run the worker (boot → join → ... → die).
#
# Mirrors the production bot's meeting-mode bringup (services/vexa-bot/core/
# entrypoint.sh), trimmed to what the v0.12 carved bot needs:
#   • Xvfb on :99           — a display for the headful Chromium @vexa/remote-browser launches.
#   • fluxbox               — a WM so the browser window manages cleanly.
#   • PulseAudio            — the audio graph: tts_sink → virtual_mic (speak), and record_sink as
#                             the default output, whose monitor a video capture records.
# The worker itself reads VEXA_BOT_CONFIG (invocation.v1) and drives the rest.
set -u

export DISPLAY="${DISPLAY:-:99}"

# A Teams meeting joined through ACS runs in a headless browser that plays and records inside its page:
# it needs no display and no sound server. The same image and setting also serve the other platforms.
needs_desktop() {
  [ "${BOT_TEAMS_JOIN_PATH:-}" != "acs" ] || ! [[ "${VEXA_BOT_CONFIG:-}" =~ \"platform\"[[:space:]]*:[[:space:]]*\"teams\" ]]
}

start_desktop() {

echo "[entrypoint] Starting Xvfb on ${DISPLAY}..."
Xvfb "${DISPLAY}" -screen 0 1920x1080x24 >/tmp/xvfb.log 2>&1 &
# Give Xvfb a moment to create the socket before anything attaches.
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [ -e "/tmp/.X11-unix/X${DISPLAY#:}" ] && break
  sleep 0.3
done

echo "[entrypoint] Starting fluxbox..."
fluxbox >/tmp/fluxbox.log 2>&1 &

echo "[entrypoint] Starting PulseAudio (no idle exit)..."
pulseaudio --start --exit-idle-time=-1 --log-target=syslog 2>/dev/null || true
sleep 1
# Voice/capture audio graph (best-effort; only the speak path strictly needs it).
pactl load-module module-null-sink sink_name=tts_sink \
  sink_properties=device.description="TTSAudioSink" 2>/dev/null || true
pactl load-module module-remap-source master=tts_sink.monitor source_name=virtual_mic \
  source_properties=device.description="VirtualMicrophone" 2>/dev/null || true
pactl set-default-source virtual_mic 2>/dev/null || true
pactl set-sink-mute tts_sink 1 2>/dev/null || true
pactl set-source-mute virtual_mic 1 2>/dev/null || true

# record_sink — where the meeting is HEARD, so a screen capture can carry its sound.
#
# The transcript does not come through here and is unaffected: the page captures the meeting's
# audio inside Chromium (record-chunker, MediaRecorder over the WebRTC streams) and never reads a
# PulseAudio source. This sink exists only so ffmpeg has something to record when RECORD_VIDEO is
# on: with no real audio device in the container, Chromium renders to the default sink, and a null
# sink's `.monitor` is the loopback of whatever was played into it.
#
# Deliberately NOT muted, unlike tts_sink: muting a null sink silences its monitor, which would
# leave the video mute for a reason nothing in the logs would explain. Best-effort like everything
# above - when this fails the video capture falls back to silent rather than not running at all.
#
# 48 kHz because that is what Chromium renders WebRTC audio at. Left to PulseAudio's 44.1 kHz
# default, the meeting was resampled 48 -> 44.1 on the way in and back again on the way out to
# ffmpeg, which is audible as distortion the in-browser recording (no PulseAudio hop) never has.
# Keep VIDEO_AUDIO_SAMPLE_RATE equal to this so the encode does not add a third resample.
pactl load-module module-null-sink sink_name=record_sink rate=48000 \
  sink_properties=device.description="MeetingRecordSink" 2>/dev/null || true
pactl set-default-sink record_sink 2>/dev/null || true
}

# A worker that turns out to need the desktop after all runs this script again for just that part.
if [ "${1:-}" = "desktop" ]; then start_desktop; exit 0; fi
export BOT_ENTRYPOINT="${BASH_SOURCE[0]}"

if needs_desktop; then start_desktop; else echo "[entrypoint] Teams over ACS: no display, no sound server"; fi

# Run the worker from its package dir so the schema path (src→../../../contracts)
# and the pnpm-linked workspace deps resolve. Always emit start + exit breadcrumbs
# so an instant crash is never silent in container stdout.
# BOT_APP_DIR/BOT_WORKER_ENTRY are overridable so the entrypoint's signal handling is
# unit-testable outside the image (entrypoint.test.ts drives a stub worker through it).
cd "${BOT_APP_DIR:-/app/core/meetings/services/bot}" || exit 1
echo "[entrypoint] Starting @vexa/bot worker (node dist/index.js, DISPLAY=${DISPLAY})..."

# SIGNAL FORWARDING (the exit-137 fix): this script is PID 1, and a PID-1 bash neither dies on
# SIGTERM nor passes it to a foreground child — so `docker stop` (and the runtime's graceful
# terminate) reached NOBODY, every stop escalated to SIGKILL (exit 137) mid-capture, and the
# bot's graceful leave (leave meeting → flush recording → terminal lifecycle callback → exit 0,
# bounded <25s by its own watchdog) never ran. Run the worker in the background and FORWARD
# TERM/INT to it; wait() resumes on the trap (128+N) so loop until the worker really exits.
node "${BOT_WORKER_ENTRY:-dist/index.js}" &
WORKER_PID=$!
trap 'kill -TERM "${WORKER_PID}" 2>/dev/null' TERM
trap 'kill -INT "${WORKER_PID}" 2>/dev/null' INT
wait "${WORKER_PID}"
EXIT_CODE=$?
while kill -0 "${WORKER_PID}" 2>/dev/null; do
  wait "${WORKER_PID}"
  EXIT_CODE=$?
done
echo "[entrypoint] @vexa/bot worker exited with code ${EXIT_CODE}"
exit ${EXIT_CODE}
