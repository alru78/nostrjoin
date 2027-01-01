# Nostr Join (LNbits WASM extension)

A public join page for a Nostr community: a newcomer gets a key, a NIP-05 name
and access to the community relay in one flow.

## Parts

| Part | Where | Does |
| --- | --- | --- |
| LNbits extension (`nostrjoin`) | LNbits | Join page, names, public keys, status, optional zap, approval |
| NIP-05 worker (`worker/`) | Cloudflare Worker on the NIP-05 domain | Answers `/.well-known/nostr.json?name=` for approved members; every minute its bot key invites approved members to the relay (NIP-86 `allowpubkey`, NIP-98 auth) |

The extension never sees a member's secret key and makes no outbound calls.
The bot's secret key lives only in the worker as an encrypted secret.

## Join flow

1. The visitor creates a key in the browser (shown once as nsec, with a QR) or pastes their npub.
2. They choose a name (2–30 characters, `a-z 0-9 - _ .`); reserved and taken names are refused.
3. Free join: approved immediately, or "pending approval" when manual approval is on.
   With a minimum amount or a zap: a Lightning invoice; the payment event approves the member.
4. Within a minute the worker invites the member to the relay; `name@domain` resolves right away.
5. Optional chat room: if the admin set a **chat room link** (a Cordn share link from Staircase or cordn.net), approved
   members see it with app steps per device. It is never part of the public community view and is not shown while
   a payment or an approval is pending; a pending member comes back with the same npub to pick it up.

Removing a member takes two steps: **Remove** in the admin page (drops the NIP-05 name and stops the worker from
inviting them again), then drop them in the relay's own admin (pyramid keeps its invite log). Dropping them only in
the relay is not enough: while they are still approved here, the worker invites them again within a minute.

## Permissions

| Permission | Why |
| --- | --- |
| `ext.storage.read` / `ext.storage.write` | Communities and members |
| `ext.storage.read_public` | Community name, description, domain, relay, minimum amount on the join page |
| `wallet.create_invoice_public` | Zap invoices into the wallet the owner chose |
| `wallet.list` | Choose that wallet |

## Build

```sh
cd dev && npm install
npm run build:keys   # static/keys.js (browser key generation, @noble/curves)
npm test             # domain tests with an in-memory host
npm run build:wasm   # wasm/module.wasm
```

## Tested

- 7 domain tests (free/paid joins, underpayment, taken and reserved names, manual approval, removal, owner isolation, browser npub ↔ server hex).
- Live on LNbits 1.7.1 (CLN backend): installed from the release, free join and a paid 21-sat zap join from a fresh browser key, NIP-05 resolved by the worker, member invited by the bot into a pyramid relay.

## Worker

```sh
cd worker && npm install
# set COMMUNITY_ID in wrangler.toml (shown in the admin page), then:
npx wrangler@4 secret put BOT_NSEC
npx wrangler@4 deploy
```
