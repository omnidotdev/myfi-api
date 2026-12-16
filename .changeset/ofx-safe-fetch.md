---
"@omnidotdev/myfi-api": patch
---

Connecting a bank by its OFX server address is now more strictly checked: the address must be a public https server name, and the connection goes only to the addresses that were checked.
