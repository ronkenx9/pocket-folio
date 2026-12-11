#!/usr/bin/env bash
# Local-only CKB devnet + three Fiber nodes. Never touches mainnet or testnet.
set -euo pipefail
umask 077
export LC_ALL=C

R=${RAIL_HOME:-"$HOME/.local/state/fiber-microstore-devnet"}
CACHE=${FIBER_CACHE:-"$HOME/.cache/fiber-microstore"}
mkdir -p "$R"
cd "$R"
R=$PWD
mkdir -p bin logs
REV=7a61b748d8cc5e55959e41f38a72f1f84916beff
FNN_SHA=58cbd37ec4aaa802e59aa6443974e449ab81a361998fac8de878146cfc2d0bb9
CKB_SHA=022b13461d081f872ec2665510861d88ecc3f5c11d0aae5a75d646251add23ec

link_or_get() {
  local name=$1 url=$2 sha=$3
  if [[ -e "$CACHE/$name" ]] && echo "$sha  $CACHE/$name" | sha256sum -c - >/dev/null; then
    ln -sfn "$CACHE/$name" "$name"
  elif [[ ! -e $name ]] || ! echo "$sha  $name" | sha256sum -c - >/dev/null; then
    curl -fsSL --retry 3 "$url" -o "$name.partial"
    mv "$name.partial" "$name"
    echo "$sha  $name" | sha256sum -c -
  fi
}

link_or_get fnn.tgz \
  https://github.com/nervosnetwork/fiber/releases/download/v0.11.0-rc1/fnn_v0.11.0-rc1-x86_64-linux-portable.tar.gz \
  "$FNN_SHA"
link_or_get ckb.tgz \
  https://github.com/nervosnetwork/ckb/releases/download/v0.202.0/ckb_v0.202.0_x86_64-unknown-linux-gnu-portable.tar.gz \
  "$CKB_SHA"

if [[ ! -x bin/fnn ]]; then
  tar xzf fnn.tgz -C bin fnn
fi
if [[ ! -x bin/ckb || ! -x bin/ckb-cli ]]; then
  tar xzf ckb.tgz --strip-components=1 -C bin --wildcards '*/ckb' '*/ckb-cli'
fi

if [[ -d "$CACHE/src/.git" && "$(git -C "$CACHE/src" rev-parse HEAD)" == "$REV" ]]; then
  ln -sfn "$CACHE/src" src
elif [[ ! -d src/.git ]]; then
  git clone -q --depth 1 --branch v0.11.0-rc1 https://github.com/nervosnetwork/fiber.git src
fi
test "$(git -C src rev-parse HEAD)" = "$REV"

if [[ -f .setup-complete ]]; then
  echo "setup already complete at $R"
  bin/ckb --version
  bin/fnn --version
  exit 0
fi
if [[ -d chain/data/db ]] && find chain/data/db -type f | grep -q .; then
  echo "chain data already exists; refusing to rewrite genesis" >&2
  exit 1
fi

bin/ckb init -C chain -c dev --force --ba-arg 0xc8328aabcd9b9e8e64fbc566c4385c3bdeb219d7
python3 - "$R" <<'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1])
toml = (root / "chain/ckb.toml").read_text()
toml = toml.replace('["Net", "Pool", "Miner", "Chain", "Stats", "Subscription", "Experiment", "Debug"]',
                     '["Net", "Pool", "Miner", "Chain", "Stats", "Subscription", "Experiment", "Debug", "IntegrationTest", "Indexer"]')
toml = toml.replace("/ip4/0.0.0.0/tcp/8115", "/ip4/127.0.0.1/tcp/8115")
(root / "chain/ckb.toml").write_text(toml)
spec = (root / "src/tests/nodes/deployer/dev.toml").read_text()
contracts = (root / "src/tests/deploy/contracts").resolve()
spec = spec.replace("../../deploy/contracts", str(contracts))
(root / "chain/specs/dev.toml").write_text(spec)
if 'funding-lock' not in spec:
    raise SystemExit("fiber contracts missing from dev spec")
PY

export HOME="$R/cli-home"
mkdir -p "$HOME"
python3 - "$R" <<'PY'
import json, pathlib, subprocess, sys
root = pathlib.Path(sys.argv[1])
cli = root / "bin/ckb-cli"
ids = {}
spec = (root / "chain/specs/dev.toml").read_text()
for i in (1, 2, 3):
    node = root / f"node{i}"
    (node / "ckb").mkdir(parents=True, exist_ok=True)
    (node / "fiber").mkdir(parents=True, exist_ok=True)
    src = root / "src/tests/nodes" / str(i)
    (node / "ckb/key").write_bytes((src / "ckb/key").read_bytes())
    (node / "fiber/sk").write_bytes((src / "fiber/sk").read_bytes())
    info = subprocess.check_output([str(cli), "util", "key-info", "--privkey-path", str(src / "ckb/plain_key")], text=True, stderr=subprocess.DEVNULL)
    lock = next(line.split()[1] for line in info.splitlines() if line.startswith("lock_arg:"))
    if not lock.startswith("0x") or len(lock) != 42:
        raise SystemExit(f"unexpected lock arg for node {i}")
    ids[f"node{i}"] = {"lock_arg": lock, "role": {1: "buyer", 2: "seller", 3: "isolated-payer"}[i]}
    spec += f"""
[[genesis.issued_cells]]
capacity = 10000_00000000
lock.code_hash = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8"
lock.args = "{lock}"
lock.hash_type = "type"
"""
    rpc = 21713 + i
    p2p = 8343 + i
    (node / "config.yml").write_text(f"""fiber:
  chain: {root}/chain/specs/dev.toml
  listening_addr: /ip4/127.0.0.1/tcp/{p2p}
  announced_addrs:
    - /ip4/127.0.0.1/tcp/{p2p}
  bootnode_addrs: []
  announce_private_addr: true
  auto_announce_node: true
  announced_node_name: fiber-{i}
  auto_accept_channel_ckb_funding_amount: 10000000000
  open_channel_auto_accept_min_ckb_funding_amount: 10000000000
  gossip_network_maintenance_interval_ms: 1000
rpc:
  listening_addr: 127.0.0.1:{rpc}
  enabled_modules:
    - channel
    - payment
    - graph
    - info
    - invoice
    - peer
ckb:
  rpc_url: http://127.0.0.1:8114
  tx_tracing_polling_interval_ms: 300
services:
  - fiber
  - rpc
  - ckb
""")
(root / "chain/specs/dev.toml").write_text(spec)
(root / "public-ids.json").write_text(json.dumps(ids, indent=2) + "\n")
PY
chmod 600 node*/ckb/key node*/fiber/sk public-ids.json
touch .setup-complete
echo "RAIL_HOME=$R"
bin/ckb --version
bin/fnn --version
git -C src rev-parse HEAD
