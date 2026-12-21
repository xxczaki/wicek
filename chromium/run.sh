#!/bin/sh
set -eu

export DISPLAY=:99
export HOME="${HOME:-/home/chromium}"
mkdir -p "$HOME" /tmp/runtime
export XDG_RUNTIME_DIR=/tmp/runtime

Xvfb "$DISPLAY" -screen 0 1280x800x24 -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &

i=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
	i=$((i + 1))
	if [ "$i" -gt 50 ]; then
		echo "Xvfb did not start" >&2
		cat /tmp/xvfb.log >&2 || true
		exit 1
	fi
	sleep 0.1
done

PROFILE_DIR=/tmp/chromium-profile
if [ -n "${DOWNLOAD_DIR:-}" ] && [ ! -e "$PROFILE_DIR/Default/Preferences" ]; then
	mkdir -p "$PROFILE_DIR/Default"
	printf '{"download":{"default_directory":"%s","prompt_for_download":false,"directory_upgrade":true}}\n' "$DOWNLOAD_DIR" >"$PROFILE_DIR/Default/Preferences"
fi

set -- chromium \
	--no-memcheck \
	--no-sandbox \
	--disable-dev-shm-usage \
	--no-first-run \
	--no-default-browser-check \
	--window-size=1280,800 \
	--use-angle=swiftshader \
	--enable-unsafe-swiftshader \
	--remote-debugging-address=127.0.0.1 \
	--remote-debugging-port=9222 \
	--remote-allow-origins='*' \
	--user-data-dir="$PROFILE_DIR" \
	"$@"

if [ -z "${BROWSER_ACTIVITY_FILE:-}" ]; then
	exec "$@"
fi

# The MCP sidecar writes the Unix time of each browser action.
pid=
while sleep 1; do
	if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
		wait "$pid" || true
		pid=
	fi
	[ -s "$BROWSER_ACTIVITY_FILE" ] || continue
	read -r last < "$BROWSER_ACTIVITY_FILE" || continue
	if [ "$(( $(date +%s) - last ))" -lt 600 ]; then
		if [ -z "$pid" ]; then
			"$@" about:blank &
			pid=$!
		fi
	elif [ -n "$pid" ]; then
		kill "$pid" 2>/dev/null || true
		wait "$pid" || true
		pid=
	fi
done
