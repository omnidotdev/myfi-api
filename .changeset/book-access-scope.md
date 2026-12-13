---
"@omnidotdev/myfi-api": patch
---

Tighten access to your books. A request can now only act on the one book it names: a request that names different books in different places is refused, so no one can write into a book they were not given access to. Loans can only be edited, deleted or viewed by people with access to their book, clearing a reconciliation line only touches lines on that reconciliation's account, and the multi-book dashboard lists only the books shared with you. Records can no longer point at another book's accounts, customers, vendors, tax jurisdictions, items, projects, tags or vehicles (they are refused as not found). Who closed a period, reviewed a transaction, uploaded a file or linked a bank is now always the signed-in person. Bank connections over OFX only reach public https bank servers and give up after 30 seconds
