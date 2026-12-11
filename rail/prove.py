#!/usr/bin/env python3
"""Prove two settled payments on one channel and one authentic isolated failure.

Reads and writes no private keys. Refuses a non-dev chain and a non-loopback RPC.
Does not reset node stores or open a channel for the isolated payer.
"""

import json
import os
import pathlib
import sys
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
RAIL = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("RAIL_HOME") or pathlib.Path.home() / ".local/state/fiber-microstore-devnet")
EVIDENCE = pathlib.Path(sys.argv[2] if len(sys.argv) > 2 else ROOT.parent / "evidence")
CKB = "http://127.0.0.1:8114"
BUYER = "http://127.0.0.1:21714"
SELLER = "http://127.0.0.1:21715"
ISOLATED = "http://127.0.0.1:21716"
ONE = 100_000_000
TWO = 200_000_000
FUNDING = 50_000_000_000  # 500 CKB, above the 100 CKB auto-accept minimum
SECP = "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8"
PEERS = {
    "1": "/ip4/127.0.0.1/tcp/8344/p2p/QmbvRjJHAQDmj3cgnUBGQ5zVnGxUKwb2qJygwNs2wk41h8",
    "2": "/ip4/127.0.0.1/tcp/8345/p2p/QmSRcPqUn4aQrKHXyCDjGn2qBVf43tWBDS2Wj9QDUZXtZp",
    "3": "/ip4/127.0.0.1/tcp/8346/p2p/QmaFDJb9CkMrXy7nhTWBY5y9mvuykre3EzzRsCJUAVXprZ",
}
EXPECTED_PUB = {
    "1": "02a64b8993f33b2ebd37a4de1c9441f491291a4e779da8e519bcfb7c1f3f56c9c0",
    "2": "02bcbd0e0d811d13363af1e5998f56e74e6aab8a7aa44005e1ce7d696a4d3f10f6",
    "3": "03032b99943822e721a651c5a5b9621043017daa9dc3ec81d83215fd2e25121187",
}


def rpc(url, method, params):
    if not url.startswith("http://127.0.0.1:"):
        raise SystemExit(f"refusing non-loopback RPC {url}")
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=40) as resp:
        data = json.load(resp)
    if data.get("error"):
        raise RuntimeError(f"{method} {data['error']}")
    return data["result"]


def n(value):
    if isinstance(value, int):
        return value
    text = str(value)
    return int(text, 16) if text.startswith(("0x", "0X")) else int(text)


def wait_rpc(url, seconds=180):
    deadline = time.time() + seconds
    last = "not started"
    while time.time() < deadline:
        try:
            return rpc(url, "node_info", [])
        except Exception as exc:  # noqa: BLE001 - startup races are expected
            last = str(exc)
            time.sleep(2)
    raise SystemExit(f"{url} did not become ready: {last}")


def mine(count):
    for _ in range(count):
        block = rpc(CKB, "generate_block", [])
        if not isinstance(block, str) or not block.startswith("0x"):
            raise SystemExit(f"generate_block returned unexpected {block!r}")


def channels(url):
    return rpc(url, "list_channels", [{}]).get("channels") or []


def ready_channels(url):
    return [c for c in channels(url) if (c.get("state") or {}).get("state_name") == "ChannelReady"]


def peers(url):
    result = rpc(url, "list_peers", [])
    if isinstance(result, dict):
        return result.get("peers") or []
    return result or []


def balance_pair():
    buyer = ready_channels(BUYER)
    seller = ready_channels(SELLER)
    if len(buyer) != 1 or len(seller) != 1:
        raise SystemExit(f"expected one ready channel, buyer={len(buyer)} seller={len(seller)}")
    if buyer[0]["channel_id"] != seller[0]["channel_id"]:
        raise SystemExit("buyer and seller ready channels differ")
    return buyer[0], seller[0]


def capacity(lock_arg):
    result = rpc(CKB, "get_cells_capacity", [{
        "script": {"code_hash": SECP, "hash_type": "type", "args": lock_arg},
        "script_type": "lock",
    }])
    return n(result["capacity"])


def new_invoice(amount, description):
    created = rpc(SELLER, "new_invoice", [{
        "amount": hex(amount),
        "currency": "Fibd",
        "description": description,
        "expiry": "0xe10",
    }])
    payment_hash = created["invoice"]["data"]["payment_hash"]
    encoded = created["invoice_address"]
    status = rpc(SELLER, "get_invoice", [{"payment_hash": payment_hash}])["status"]
    if status != "Open":
        raise SystemExit(f"new invoice {payment_hash} status {status}")
    return payment_hash, encoded


def settle(amount, description):
    before_b, before_s = balance_pair()
    payment_hash, encoded = new_invoice(amount, description)
    sent = rpc(BUYER, "send_payment", [{"invoice": encoded, "timeout": "0x5a"}])
    deadline = time.time() + 90
    payment = None
    while time.time() < deadline:
        payment = rpc(BUYER, "get_payment", [{"payment_hash": payment_hash}])
        if payment["status"] in ("Success", "Failed"):
            break
        time.sleep(1)
    invoice = rpc(SELLER, "get_invoice", [{"payment_hash": payment_hash}])
    after_b, after_s = balance_pair()
    fee = n(payment.get("fee") or 0)
    buyer_delta = n(before_b["local_balance"]) - n(after_b["local_balance"])
    seller_delta = n(after_s["local_balance"]) - n(before_s["local_balance"])
    preimage = payment.get("payment_preimage")
    ok = (
        payment["status"] == "Success"
        and invoice["status"] == "Paid"
        and bool(preimage)
        and seller_delta == amount
        and buyer_delta == amount + fee
        and after_b["channel_id"] == before_b["channel_id"]
    )
    if not ok:
        raise SystemExit(json.dumps({
            "failed_payment": description,
            "send_payment": sent,
            "payer_status": payment["status"],
            "recipient_status": invoice["status"],
            "buyer_delta": buyer_delta,
            "seller_delta": seller_delta,
            "fee": fee,
            "error": payment.get("failed_error"),
        }, indent=2))
    return {
        "description": description,
        "amount_shannons": amount,
        "payment_hash": payment_hash,
        "channel_id": after_b["channel_id"],
        "payer_status": payment["status"],
        "recipient_status": invoice["status"],
        "fee_shannons": fee,
        "buyer_local_delta_shannons": -buyer_delta,
        "seller_local_delta_shannons": seller_delta,
        "preimage_present": True,
        "buyer_local_after": n(after_b["local_balance"]),
        "seller_local_after": n(after_s["local_balance"]),
    }


def isolate():
    existing = channels(ISOLATED)
    if existing:
        raise SystemExit("isolated payer already has a channel; refusing to alter it")
    for peer in peers(ISOLATED):
        address = peer.get("address") or peer.get("pubkey")
        if address:
            rpc(ISOLATED, "disconnect_peer", [{"address": address} if "address" in peer else {"pubkey": address}])
    time.sleep(1)


def failed_route(lock_arg):
    before_b, before_s = balance_pair()
    payment_hash, encoded = new_invoice(ONE, "isolated-route-failure")
    funded = capacity(lock_arg)
    peer_count = len(peers(ISOLATED))
    channel_count = len(channels(ISOLATED))
    if funded <= 0 or peer_count != 0 or channel_count != 0:
        raise SystemExit(f"isolation precondition failed funded={funded} peers={peer_count} channels={channel_count}")
    error = None
    try:
        rpc(ISOLATED, "send_payment", [{"invoice": encoded, "timeout": "0x1e"}])
    except RuntimeError as exc:
        error = str(exc)
    payment = None
    deadline = time.time() + 40
    while time.time() < deadline:
        try:
            payment = rpc(ISOLATED, "get_payment", [{"payment_hash": payment_hash}])
        except RuntimeError:
            payment = None
            break
        if payment["status"] in ("Success", "Failed"):
            break
        time.sleep(1)
    invoice = rpc(SELLER, "get_invoice", [{"payment_hash": payment_hash}])
    after_b, after_s = balance_pair()
    status = None if payment is None else payment["status"]
    unchanged = (
        n(before_b["local_balance"]) == n(after_b["local_balance"])
        and n(before_s["local_balance"]) == n(after_s["local_balance"])
        and n(before_b["remote_balance"]) == n(after_b["remote_balance"])
        and n(before_s["remote_balance"]) == n(after_s["remote_balance"])
    )
    authentic = status != "Success" and invoice["status"] == "Open" and unchanged and (status == "Failed" or error)
    if status not in (None, "Failed") or not authentic:
        raise SystemExit(json.dumps({
            "false_or_inconclusive_failure": True,
            "payer_status": status,
            "recipient_status": invoice["status"],
            "error": error,
            "balances_unchanged": unchanged,
        }, indent=2))
    return {
        "description": "isolated funded payer has no peer and no channel",
        "amount_shannons": ONE,
        "payment_hash": payment_hash,
        "on_chain_capacity_shannons": funded,
        "peer_count": peer_count,
        "channel_count": channel_count,
        "payer_status": status or "rpc_rejected",
        "payer_error": error or (payment or {}).get("failed_error"),
        "recipient_status": invoice["status"],
        "balances_unchanged": unchanged,
        "buyer_seller_channel_id": before_b["channel_id"],
    }


def main():
    info = rpc(CKB, "get_blockchain_info", [])
    if info.get("chain") != "ckb_dev":
        raise SystemExit(f"refusing chain {info.get('chain')}")
    versions = {}
    infos = {}
    for name, url in (("buyer", BUYER), ("seller", SELLER), ("isolated", ISOLATED)):
        node = wait_rpc(url)
        infos[name] = node
        versions[name] = {"version": node["version"], "commit_hash": node["commit_hash"]}
        index = {"buyer": "1", "seller": "2", "isolated": "3"}[name]
        if node["pubkey"] != EXPECTED_PUB[index]:
            raise SystemExit(f"{name} pubkey does not match the pinned e2e fixture")
    isolate()
    seller_pub = infos["seller"]["pubkey"]
    buyer_peers = json.dumps(peers(BUYER))
    if seller_pub not in buyer_peers and PEERS["2"] not in buyer_peers:
        rpc(BUYER, "connect_peer", [{"address": PEERS["2"]}])
        time.sleep(2)
    if not ready_channels(BUYER):
        rpc(BUYER, "open_channel", [{
            "pubkey": seller_pub,
            "funding_amount": hex(FUNDING),
            "public": True,
        }])
        deadline = time.time() + 180
        while time.time() < deadline and not ready_channels(BUYER):
            mine(4)
            time.sleep(1)
    pair = ready_channels(BUYER)
    if len(pair) != 1:
        raise SystemExit(f"channel did not become ready; states={channels(BUYER)}")
    first = settle(ONE, "one-test-ckb")
    second = settle(TWO, "two-test-ckb")
    if first["channel_id"] != second["channel_id"] or first["payment_hash"] == second["payment_hash"]:
        raise SystemExit("payments were not two distinct successes on one channel")
    ids = json.loads((RAIL / "public-ids.json").read_text())
    failure = failed_route(ids["node3"]["lock_arg"])
    if failure["buyer_seller_channel_id"] != first["channel_id"]:
        raise SystemExit("failure observation moved to a different channel")
    EVIDENCE.mkdir(parents=True, exist_ok=True)
    proof = {
        "network": "ckb_dev",
        "loopback_only": True,
        "versions": versions,
        "ckb_version_source": "ckb v0.202.0 portable release, chain name ckb_dev",
        "ports": {
            "ckb_rpc": 8114,
            "buyer_rpc": 21714,
            "seller_rpc": 21715,
            "isolated_payer_rpc": 21716,
            "buyer_p2p": 8344,
            "seller_p2p": 8345,
            "isolated_p2p": 8346,
        },
        "channel_id": first["channel_id"],
        "successes": [first, second],
        "failure": failure,
    }
    (EVIDENCE / "rail-proof.json").write_text(json.dumps(proof, indent=2) + "\n")
    print(json.dumps({"ok": True, "evidence": str(EVIDENCE / "rail-proof.json"), "channel_id": first["channel_id"]}, indent=2))


if __name__ == "__main__":
    main()
