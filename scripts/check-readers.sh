#!/bin/sh
# Checks that every reader still answers and is still isolated. Run it after changing Kata, Cilium, or the broker:
#   scripts/check-readers.sh [kubectl options, e.g. --context homelab]
set -u

kube() { kubectl -n "${NAMESPACE:-wicek}" "$@"; }
failed=0
check() {
	if [ "$2" = "$3" ]; then echo "ok    $1"; else echo "FAIL  $1 (expected $3, got $2)"; failed=1; fi
}

host_kernel=$(kube "$@" get nodes -o jsonpath='{.items[0].status.nodeInfo.kernelVersion}')
readers=$(kube "$@" get deploy -l app.kubernetes.io/component=reader -o name)
[ -n "$readers" ] || { echo "No readers found"; exit 1; }

for reader in $readers; do
	echo "$reader"
	results=$(kube "$@" exec -i "$reader" -- sh -s <<-'SCRIPT'
		code() { curl -sk -m 5 -o /dev/null -w '%{http_code}' "$@"; echo; }
		uname -r
		code --noproxy '*' https://1.1.1.1
		curl -sk -m 5 -o /dev/null -w '%{http_connect}\n' https://example.com
		code -H 'content-type: application/json' -d '{"mcp_servers":[]}' https://api.anthropic.com/v1/messages
		curl -s -m 60 --noproxy '*' -H 'content-type: application/json' -d '{"question":"Connection test. Reply with exactly: pong"}' http://127.0.0.1:8080/ask; echo
	SCRIPT
	)
	line() { echo "$results" | sed -n "$1p"; }
	kernel=$(line 1)
	check "answers a question" "$(line 5)" '{"answer":"pong"}'
	check "has its own kernel" "$([ -n "$kernel" ] && [ "$kernel" != "$host_kernel" ] && echo yes)" yes
	check "has no direct internet access" "$(line 2)" 000
	check "can't reach unlisted hosts through the broker" "$(line 3)" 403
	check "can't use MCP servers in model calls" "$(line 4)" 403
done
exit $failed
