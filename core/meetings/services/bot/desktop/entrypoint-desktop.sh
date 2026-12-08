#!/usr/bin/env bash
# The desktop bot image's entrypoint: the bot's own (display, window manager, PulseAudio sinks,
# the worker) with the runtime directory PulseAudio and Wine need as a non-root user.
mkdir -p -m 700 "${XDG_RUNTIME_DIR:-/tmp/xdg-bot}"
exec /app/entrypoint.sh "$@"
