# Local Fiber devnet

Loopback only. This runs the official Fiber v0.11.0-rc1 portable binary against the official CKB v0.202.0 portable binary and the Fiber repository's dev chain spec at commit `7a61b748d8cc5e55959e41f38a72f1f84916beff`. It does not connect to public Fiber, CKB testnet or mainnet, and it spends no real funds.

| Role | RPC | Fiber P2P |
| --- | --- | --- |
| CKB devnet (`ckb_dev`) | `127.0.0.1:8114` | `127.0.0.1:8115` |
| Demo wallet with a channel (node 1) | `127.0.0.1:21714` | `127.0.0.1:8344` |
| Seller (node 2) | `127.0.0.1:21715` | `127.0.0.1:8345` |
| Wallet with no channel (node 3) | `127.0.0.1:21716` | `127.0.0.1:8346` |

```bash
rail/setup.sh     # once
rail/run.sh       # leave running
rail/prove.py     # once, and any time you want to re-prove the rail
rail/monitor.py   # optional live view of channel balances
```

- `setup.sh` downloads the pinned binaries, checks their SHA-256, and writes a dev chain and three node configs. It refuses to overwrite an existing chain.
- `run.sh` is the supervisor. It starts the chain and the three nodes, mines a local block every two seconds, and resumes existing state without a reset.
- `prove.py` opens one 500 test CKB channel from node 1 to node 2 if none is ready. It then pays 1 and 2 test CKB and requires payer `Success`, seller invoice `Paid`, a preimage, and exact balance changes on that one channel. Last, it asks node 3, which has funds on chain but no peer and no channel, to pay a fresh invoice, and requires that attempt to fail with the invoice still `Open` and no balance moved. `Received` or pending is never counted as success or failure. Results go to `evidence/rail-proof.json` without preimages or keys.

Runtime state lives in `~/.local/state/fiber-microstore-devnet`, or in `RAIL_HOME` if you set it for all four commands. The node keys there are the public test fixtures from the Fiber repository. To start over, stop `run.sh` and delete that directory.
