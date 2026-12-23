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

# At its memory limit Chromium can thrash for minutes before the kernel kills
# it, and that disk traffic slows down the whole node. Kill it at 75% instead,
# which leaves room for the parts of its binary it keeps reading.
# The container keeps running, so the profile survives.
is_near_memory_limit() {
	limit=$(cat /sys/fs/cgroup/memory.max 2>/dev/null) || return 1
	[ "$limit" != max ] || return 1
	while read -r name bytes; do
		[ "$name" = anon ] || continue
		[ "$bytes" -gt "$((limit / 100 * 75))" ]
		return
	done </sys/fs/cgroup/memory.stat
	return 1
}

# The caller writes the Unix time of each browser action.
pid=
while sleep 1; do
	if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
		wait "$pid" || true
		pid=
	fi
	if [ -n "$pid" ] && is_near_memory_limit; then
		echo "Chromium is close to the memory limit, killing it" >&2
		kill -KILL "-$pid" 2>/dev/null || true
		wait "$pid" || true
		pid=
		sleep 2
	fi
	[ -s "$BROWSER_ACTIVITY_FILE" ] || continue
	read -r last < "$BROWSER_ACTIVITY_FILE" || continue
	if [ "$(( $(date +%s) - last ))" -lt 600 ]; then
		if [ -z "$pid" ]; then
			setsid "$@" about:blank &
			pid=$!
		fi
	elif [ -n "$pid" ]; then
		kill "$pid" 2>/dev/null || true
		wait "$pid" || true
		pid=
	fi
done
