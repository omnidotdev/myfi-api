---
"@omnidotdev/myfi-api": patch
---

AI categorization asks the model once more when its answer is blank, cut off, malformed, or names accounts outside the book's chart. Import categorization no longer saves such an answer (an unusable confidence can no longer auto-approve an entry, and a missing one no longer fails the import); the transaction stays uncategorized for review. An interactive suggestion that is still unusable after the retry answers with a clear message to try again
