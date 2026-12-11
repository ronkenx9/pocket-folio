#!/usr/bin/env python3
"""Loopback JSON-RPC helper. Refuses any URL that is not 127.0.0.1."""

import json
import sys
import urllib.request

def call(url, method, params):
    if not url.startswith("http://127.0.0.1:"):
        raise SystemExit(f"refusing non-loopback RPC {url}")
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)

def main():
    url, method, raw = sys.argv[1:]
    print(json.dumps(call(url, method, json.loads(raw))))

if __name__ == "__main__":
    main()
