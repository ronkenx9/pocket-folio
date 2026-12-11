#!/usr/bin/env bash
# Supervisor for the loopback devnet. Does not reset chain or Fiber stores.
set -euo pipefail
umask 077
cd "${RAIL_HOME:-"$HOME/.local/state/fiber-microstore-devnet"}"
test -f .setup-complete
exec 9>run.lock
if ! flock -n 9; then
  echo "rail supervisor already running"
  exit 0
fi
mkdir -p logs
pids=()
cleanup() {
  local pid
  for pid in "${pids[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 0' TERM INT

bin/ckb run -C chain --indexer >logs/ckb.log 2>&1 &
pids+=($!)
echo $! >logs/ckb.pid

rpc() {
  curl --noproxy '*' -fsS --max-time 5 -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[]}" \
    http://127.0.0.1:8114
}

ready=0
for _ in $(seq 1 90); do
  kill -0 "${pids[0]}"
  if rpc get_blockchain_info 2>/dev/null | jq -e '.result.chain == "ckb_dev"' >/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
test "$ready" = 1
# Official e2e mines before Fiber starts. These are local dummy-PoW blocks only.
for _ in $(seq 1 20); do
  rpc generate_block | jq -e '.result | type == "string"' >/dev/null
done

# Passwords are the public Fiber e2e fixture passwords, not operator secrets.
for i in 1 2 3; do
  FIBER_SECRET_KEY_PASSWORD="password${i}" bin/fnn -d "$PWD/node${i}" >"logs/node${i}.log" 2>&1 &
  pids+=($!)
  echo $! >"logs/node${i}.pid"
done

while true; do
  for pid in "${pids[@]}"; do
    kill -0 "$pid"
  done
  rpc generate_block | jq -e '.result | type == "string"' >/dev/null
  sleep 2
done
