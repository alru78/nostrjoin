# Nostr Join (LNbits WASM extension) – design (2026-11-27)

Goal: one public page where a newcomer gets a Nostr identity for the Rostock community:
key → name@nostr.ruxit.tech → access to the community relay (pyramid, wss://community.ruxit.tech).

## Decisions (user, 11-27)
- NIP-05 domain: name@nostr.ruxit.tech, served by a NEW Cloudflare Worker on the custom domain
  nostr.ruxit.tech (only /.well-known/nostr.json; proxies the member list from the extension's public API).
  Not the ruxit.tech nip05 Worker, not community.ruxit.tech (that host is pyramid at LNVPS).
- Relay access: a dedicated community BOT key, invited by alru in pyramid with invite rights, adds members via
  NIP-86 management API (`allowpubkey`, NIP-98 auth signed by the bot). Bot nsec stored in the extension (admin).
- Price: free + optional zap. Spam brake: configurable minimum sats (0 = free) + optional manual approval.
- Logo: dark background, purple "NIP 5"-style badge, bold condensed lettering (user's inspiration screenshot).

## Flow
1. Public page (sandboxed iframe, no fetch): generates the key IN THE BROWSER (bundled @noble/curves schnorr,
   crypto.getRandomValues), shows nsec + QR to save, user picks a name (+ optional zap amount).
   Alternative: paste own npub (existing Nostr users).
2. POST join (public): validates name (a-z0-9-_ , reserved list), pubkey (hex/npub); stores member as `pending`
   (ext.storage.append_public). If amount > 0: invoice (wallet.create_invoice_public), member `pending_payment`,
   onInvoicePaid → `pending`.
3. Extension-wide schedule (every minute, scheduler.extension): for `pending` members (or `approved` when manual
   approval is on): http.request POST https://community.ruxit.tech (NIP-86 allowpubkey, NIP-98 by bot) → `active`.
   Reason for the schedule: public routes have no http.request (needs authenticated/event/schedule context).
4. Public GET members (names → hex, active only) → Worker builds nostr.json {names, relays}.
5. Admin page: settings (community name, relay URL, bot nsec, wallet, min sats, manual approval, reserved names),
   member list, approve/remove (remove = NIP-86 banpubkey/disallow + drop NIP-05).

## Constraints found (LNbits WASM docs, dev branch)
- UI iframe: no fetch/XHR/WebSocket, no inline scripts, no eval; Vue render() only; static .js/.css/.png only.
- http.request: HTTPS approved origins, 5 s timeout, 64 KiB body, not from plain public routes.
- lnbits#4389 (Nostr host API, merged to dev 11-27) runs keys server-side → NOT used for member keys; could later
  replace the bundled schnorr for the bot signature once released. v1 signs NIP-98 with bundled @noble/curves.

## Prerequisites (user)
- Create the bot key (e.g. in a signer/app), give it a profile ("Rostock Community bot"), invite it in pyramid
  with invite rights.
- LNbits on cranky must allow the extension's http.request origin https://community.ruxit.tech.

## Change after checking LNbits limits (11-27, same day)
The bot does NOT live in the extension. WASM guests have a 100M-fuel / 5 s budget and schnorr signing in the
interpreted guest JS risked exceeding it; also #4389 (native signing) is only on dev. So:
- Extension = membership only (join page, names, pubkeys, status, zap, approval). No http.request, no keys.
- worker/ (CF Worker nostr.ruxit.tech) = NIP-05 for approved members + every-minute relay sync with the bot
  (BOT_NSEC as Worker secret; NIP-86 listallowedpubkeys + allowpubkey, NIP-98 auth). Tested 11-27 against the
  real relay with a throwaway key: auth accepted, non-member correctly refused ("isn't an active member").
- Removing relay access stays in pyramid's admin (keeps its invite log).
