#!/usr/bin/env python3
"""Live view of the local Fiber nodes while you use the store. Read-only, loopback only."""

import json
import sys
import time
import urllib.request

SELLER = "http://127.0.0.1:21715"
WALLET = "http://127.0.0.1:21714"
NO_CHANNEL = "http://127.0.0.1:21716"
CKB = "http://127.0.0.1:8114"


def rpc(url, method, params):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=5) as resp:
        return json.load(resp)["result"]


def ckb(shannons):
    return f"{shannons / 100_000_000:10.2f} test CKB"


def ready(url):
    channels = rpc(url, "list_channels", [{}]).get("channels") or []
    return [c for c in channels if (c.get("state") or {}).get("state_name") == "ChannelReady"]


def main():
    chain = rpc(CKB, "get_blockchain_info", [])["chain"]
    if chain != "ckb_dev":
        raise SystemExit(f"refusing chain {chain}")
    version = rpc(SELLER, "node_info", [])["version"]
    events, last = [], None
    while True:
        try:
            seller, wallet = ready(SELLER), ready(WALLET)
            stranded = len(rpc(NO_CHANNEL, "list_channels", [{}]).get("channels") or [])
            balance = int(seller[0]["local_balance"], 16) if seller else 0
            if last is not None and balance != last:
                events.append(f"  {time.strftime('%H:%M:%S')}  seller received {ckb(balance - last).strip()}")
            last = balance
            lines = [
                "", "  LIVE FROM THE LOCAL FIBER NODES",
                f"  chain {chain} · Fiber {version} · test CKB only", "",
                f"  Channel {seller[0]['channel_id'][:14]}…  {seller[0]['state']['state_name']}" if seller else "  No ready channel",
                "", f"  Seller node      {ckb(balance)}",
                f"  Demo wallet      {ckb(int(wallet[0]['local_balance'], 16)) if wallet else '   no channel'}",
                f"  No-channel wallet        channels: {stranded}", "",
                "  Changes seen on the seller node:",
            ] + (events[-8:] or ["  none yet"])
        except Exception as error:  # noqa: BLE001 - keep the view alive across node restarts
            lines = ["", f"  Fiber nodes unreachable: {type(error).__name__}"]
        sys.stdout.write("\033[?25l\033[2J\033[H" + "\n".join(lines) + "\n")
        sys.stdout.flush()
        time.sleep(0.5)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
