# Pocket Folio

A tiny store for two original branching short stories, The Last Relay (1 test CKB) and Tide Index (2 test CKB). A reader previews a story for free, buys one ending with a Fiber payment, and comes back to buy the other on the same payment channel. The seller sees which title sold, what was received, and which access each sale granted.

It was built for the "Show Me the Use Case" Fiber Network product hackathon. It is a working local demo, not a launched product. There are no users, no revenue and no validated demand; see [docs/submission.md](docs/submission.md) for what is and is not known.

## What is real and what is not

| Part | Status |
| --- | --- |
| Invoices, payments, settlement, the failed payment | Real Fiber v0.11.0-rc1 nodes on a local CKB devnet. Test CKB only. |
| The paying wallets | Two prepared local Fiber nodes that the page can ask to pay. A real reader would bring their own funded wallet. Funding a wallet and opening a channel are not part of the buyer flow. |
| The static sample (`npm run build`) | No Fiber node. Its checkout click-through is marked SIMULATED. Its results list is marked RECORDED and comes from `evidence/store-e2e.json`. |
| Unit tests (`npm test`) | Stand-in nodes. They check the store's rules and are not payment evidence. |
| Prices | Test CKB amounts. They are not dollar quotes. |

Nothing here touches CKB mainnet, the public testnet, a public Fiber node or a hosted LSP.

## Run it

Needs Linux x86_64, Node 24 or newer, Python 3, git, curl, jq and openssl. No npm packages are installed. The first step downloads the official Fiber v0.11.0-rc1 and CKB v0.202.0 release binaries (checksums pinned in `rail/setup.sh`) and the Fiber repository at tag v0.11.0-rc1 for its dev chain spec.

```bash
cd Capy   # the folder you cloned into

# 1. Once: build a local dev chain and three Fiber node configs under ~/.local/state/fiber-microstore-devnet
rail/setup.sh

# 2. Terminal A, leave running: CKB devnet plus three Fiber nodes, all on 127.0.0.1
rail/run.sh

# 3. Terminal B, once: open the buyer-seller channel and prove the rail
#    (two settled payments on one channel, one real failed route)
rail/prove.py

# 4. Terminal B: configure and start the store
cp .env.example .env.local
sed -i "s/^SELLER_TOKEN=.*/SELLER_TOKEN=$(openssl rand -hex 24)/" .env.local
npm start
```

Open http://127.0.0.1:8787 in a browser on the same machine. The store answers only on loopback.

Optional, in a third terminal: `rail/monitor.py` shows the seller's and the wallet's channel balances live from the nodes while you click.

## What to try

1. **Preview.** Click Preview on The Last Relay. The preview text is public; the story is not in the page.
2. **Buy and stay locked.** Click Buy. The seller's node issues an invoice. The order says "Pending, not unlocked".
3. **Pay.** Click "Pay from the demo wallet". The order turns Paid only after the seller's node reports the invoice `Paid` and the paying node reports `Success`. Open the story and play to an ending.
4. **Fail for real.** Preview and buy Tide Index, then click "Try the wallet with no channel". That node holds test CKB on chain but has no channel, so Fiber cannot build a route. The order says "Failed, not unlocked", the invoice is cancelled, and the story stays locked.
5. **Repeat purchase.** Click "Start another order" and pay from the demo wallet. This second sale uses the same channel as the first.
6. **Restore.** Reload the page, or click "Restore purchases". Both stories open again and nothing is charged. A private window owns nothing.
7. **Seller desk.** Open "Seller desk" and paste the `SELLER_TOKEN` from `.env.local`. It lists receipts, the failed attempt, and one access grant per paid order.

To pay like an outside wallet instead of using the page's button, send the invoice from the funded node yourself and then click "Check payment":

```bash
rail/rpc.py http://127.0.0.1:21714 send_payment '[{"invoice":"<invoice from the order>"}]'
```

## Tests

```bash
npm test             # 11 tests, stand-in nodes: grant rules, duplicates, restore, access, static sample
npm run test:fiber   # real Fiber: needs steps 1 to 3 above; writes evidence/store-e2e.json
```

`npm run test:fiber` starts its own copy of the store on a spare port with a temporary database and drives it over HTTP. It checks, against the live nodes:

- a pending order stays locked
- a first purchase settles (payer `Success`, seller invoice `Paid`, seller channel balance +1 test CKB) and unlocks
- paying or ordering the same story again sends no payment and grants nothing
- a payment from the wallet with no channel fails, the invoice is `Cancelled`, the story stays locked and no balance moves
- the cancelled invoice cannot be paid later, even by the funded wallet
- a second purchase settles on the same channel (+2 test CKB)
- purchases survive a store restart, and another browser owns nothing
- an invoice paid from outside the page unlocks on the next check
- the seller ledger total equals the change in the seller node's channel balance

Each run pays 4 test CKB from the demo wallet to the seller. The channel is funded with 500, so it can be repeated many times.

## How a purchase is decided

- One order has one Fiber invoice, created by the seller's node with `new_invoice`. The store keeps the payment hash and refuses a hash it has seen before.
- A story unlocks only when the seller's node reports that invoice `Paid`. When the page's demo wallet sent the payment, the store also waits for that node to report `Success`. `Open`, `Received`, `Created` and `Inflight` never unlock.
- The unlock and the order's move to paid happen in one database transaction, and a buyer can hold one grant per story. Repeated checks, repeated pay clicks and concurrent requests cannot grant twice.
- When a payment fails, the store cancels the invoice on the seller's node and marks the order failed only after the node confirms the cancellation. A failed order can never be paid later; the buyer starts a new one.
- If the connection to the paying node drops mid-send, the order stays "processing" and the store does not send again by itself.
- A buyer is a random token in an HttpOnly, SameSite=Strict cookie. The store keeps only its hash. Clearing cookies loses access; there are no accounts.
- The store calls five Fiber RPC methods and no others: `new_invoice`, `get_invoice`, `cancel_invoice` on the seller, and `send_payment`, `get_payment` on a demo wallet.

## Static sample for a public page

```bash
npm run build        # writes dist/
```

`dist/` is a static site with no server. It has no paid story text and its Content-Security-Policy allows no network calls. Every checkout step in it is labeled SIMULATED, and the results section is labeled RECORDED with the date of the run. Set `DEMO_VIDEO_URL` and `SOURCE_URL` when building to add links to the recording and the source. It can be hosted on any static host; `dist/_headers` works on Netlify and Cloudflare Pages.

Do not host the store itself (`server.mjs`). It is a local demo service: it refuses non-loopback clients, and with `DEMO_PAYER=1` it can spend from the demo wallets.

## Safety notes

- The devnet keys are the public test fixtures from the Fiber repository. They are copied into the runtime directory outside this repository and must never hold real funds.
- `.env.local` and `.local/` are git-ignored. No token, key or preimage is logged or returned by the API.
- All Fiber RPC URLs must be numeric loopback addresses or the store refuses to start.

## Known limits

- Wallet funding, channel opening and its on-chain wait happen in `rail/prove.py`, before the buyer flow. They are the hardest part for a real reader and are not solved here.
- The seller can receive only as much as the channel can carry, and must be online to be paid.
- No refunds, fiat pricing, cash-out, accounts, or recovery after cookie loss.
- Once a buyer has read a story the text is in their browser; this is access control for a demo, not copy protection.
- An invoice expires after 15 minutes. An expired order stays locked and the buyer starts another.
- Tested on Linux x86_64 only.

## Layout

| Path | What it holds |
| --- | --- |
| `server.mjs`, `store.mjs`, `fiber.mjs` | The store: HTTP API, order rules with SQLite, Fiber RPC client |
| `public/` | The storefront and the static sample page |
| `content/` | The two paid stories, served only to a buyer who owns them |
| `rail/` | Local devnet: setup, supervisor, rail proof, live monitor |
| `test/` | Unit tests and the real-Fiber end-to-end check |
| `evidence/` | Sanitized results from real local runs |
| `scripts/static.mjs` | Builds the static sample |
| `scripts/record-demo.mjs` | Optional: re-records the demo video |
| `docs/` | Pitch deck and CKBoost submission draft |
