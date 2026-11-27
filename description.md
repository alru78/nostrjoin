A public join page for a Nostr community. A newcomer creates a Nostr key in
their own browser (or uses an existing npub), picks a name and joins, for free
or with a zap.

- Keys are generated in the visitor's browser; the server only stores the name
  and the public key
- Free, a minimum amount, or an optional zap, paid into your chosen wallet
- Optional manual approval of new members
- Reserved names (admin, support, bot… plus your own list)
- Approved members are exposed to a NIP-05 worker (name@your-domain) that can
  also add them to your community relay
