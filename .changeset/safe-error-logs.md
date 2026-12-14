---
"@omnidotdev/myfi-api": patch
---

Server logs no longer record your financial records when a database query fails. Failures in bank and payroll syncs, scheduled closes and recurring entries, and saving invoices, bills, and other records are logged by their message and the database's own error, without the transactions, amounts, names, or memos being saved.
