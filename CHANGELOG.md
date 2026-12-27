# @omnidotdev/myfi-api

## 0.1.1

### Patch Changes

- [#45](https://github.com/omnidotdev/myfi-api/pull/45) [`432b612`](https://github.com/omnidotdev/myfi-api/commit/432b612aa3af7605154ef11a2cc2ec93d727bdea) Thanks [@coopbri](https://github.com/coopbri)! - Requests to the REST API with a missing or rejected sign-in now get a 401 Unauthorized response instead of a server error.

- [#37](https://github.com/omnidotdev/myfi-api/pull/37) [`9de2a00`](https://github.com/omnidotdev/myfi-api/commit/9de2a004fbd040df5ba2b4568c9301744eb8ff2f) Thanks [@coopbri](https://github.com/coopbri)! - Tighten access to your books. A request can now only act on the one book it names: a request that names different books in different places is refused, so no one can write into a book they were not given access to. Loans can only be edited, deleted or viewed by people with access to their book, clearing a reconciliation line only touches lines on that reconciliation's account, and the multi-book dashboard lists only the books shared with you. Records can no longer point at another book's accounts, customers, vendors, tax jurisdictions, items, projects, tags or vehicles (they are refused as not found). Who closed a period, reviewed a transaction, uploaded a file or linked a bank is now always the signed-in person. Bank connections over OFX only reach public https bank servers and give up after 30 seconds

- [#41](https://github.com/omnidotdev/myfi-api/pull/41) [`ac36650`](https://github.com/omnidotdev/myfi-api/commit/ac3665070197a318f1c0f841bf299cbbbe5ab50a) Thanks [@coopbri](https://github.com/coopbri)! - Someone who leaves a workspace now loses its books straight away. Opening, listing or changing a book takes current membership of the workspace the book belongs to, so access shared with a person ends when they leave, even if their grant is still on record. Their grants on the workspace's books are also removed when the workspace reports them gone, and an hourly check removes any that were missed (it needs `AUTHZ_API_URL` and `AUTHZ_SERVICE_KEY`). A book whose only owner left is now owned by the workspace's owners and admins, so its records are never stranded; a book that still has an owner stays private to the people it was shared with

- [#39](https://github.com/omnidotdev/myfi-api/pull/39) [`b5dbe0f`](https://github.com/omnidotdev/myfi-api/commit/b5dbe0ff78d6435e7c0284697e937e6290f08393) Thanks [@coopbri](https://github.com/coopbri)! - Security: dependency update. The GraphQL server now runs GraphQL Yoga 5, the version the API is built and tested against, instead of an older copy with an unpatched dependency advisory. Errors for malformed or invalid GraphQL requests now include an error code (`extensions.code`)

- [#42](https://github.com/omnidotdev/myfi-api/pull/42) [`9b3b412`](https://github.com/omnidotdev/myfi-api/commit/9b3b41207f5bbaa48dc46700c9e1e0d87ed52bab) Thanks [@coopbri](https://github.com/coopbri)! - Connecting a bank by its OFX server address is now more strictly checked: the address must be a public https server name, and the connection goes only to the addresses that were checked.

- [#48](https://github.com/omnidotdev/myfi-api/pull/48) [`e3e9f55`](https://github.com/omnidotdev/myfi-api/commit/e3e9f5512c55f30e51ec226a398c188f688aacf5) Thanks [@coopbri](https://github.com/coopbri)! - When something goes wrong, MyFi now shows a short, plain message instead of technical details.

- [#46](https://github.com/omnidotdev/myfi-api/pull/46) [`203272b`](https://github.com/omnidotdev/myfi-api/commit/203272b461792443f2d299ce04fd21870acd62b0) Thanks [@coopbri](https://github.com/coopbri)! - MyFi now accepts only EdDSA-signed sign-in tokens, matching Omni's identity service, and refuses sign-in tokens that never expire.

- [#44](https://github.com/omnidotdev/myfi-api/pull/44) [`1345d21`](https://github.com/omnidotdev/myfi-api/commit/1345d218821e52afd45572a4f286900cf27730b5) Thanks [@coopbri](https://github.com/coopbri)! - Rate limits on price lookups, bank syncs and category suggestions now count signed-in users only by a verified sign-in and everyone else by their real address (an IPv6 visitor by their network block).

- [#40](https://github.com/omnidotdev/myfi-api/pull/40) [`1d8e7a1`](https://github.com/omnidotdev/myfi-api/commit/1d8e7a1ed62811a559c77eaf3e8fb2e33a4ba8b6) Thanks [@coopbri](https://github.com/coopbri)! - Server logs now record what kind of error happened and where, without the text of the error message.

- [#43](https://github.com/omnidotdev/myfi-api/pull/43) [`f35bba2`](https://github.com/omnidotdev/myfi-api/commit/f35bba2b2913e82897c5ad3b5b61d1868f4fa48c) Thanks [@coopbri](https://github.com/coopbri)! - MyFi now records requests made with sign-in tokens issued for other apps. Nothing is refused yet.

## 0.1.0

### Minor Changes

- [#34](https://github.com/omnidotdev/myfi-api/pull/34) [`bf99b3f`](https://github.com/omnidotdev/myfi-api/commit/bf99b3f7c7ff783476e6380f00ebbc66925a34f2) Thanks [@coopbri](https://github.com/coopbri)! - "Download your data" now includes your MyFi data: every book in your personal workspace with its chart of accounts, transactions, invoices, bills, customers, vendors, budgets, payroll totals, and the taxpayer ids you recorded, plus the books you are a member of. Attached files are listed by name and size and can be downloaded from MyFi; bank and payroll connection credentials are never included

- [#22](https://github.com/omnidotdev/myfi-api/pull/22) [`4caa5d2`](https://github.com/omnidotdev/myfi-api/commit/4caa5d2f9d3ec7cbba240ef36dc38dfa5f317465) Thanks [@coopbri](https://github.com/coopbri)! - AI categorization suggestions now tell you when a workspace needs Omni credits or a Pro plan to use AI, instead of reporting that its AI allowance is used up. Background categorization keeps using your rules in the meantime.

- [#33](https://github.com/omnidotdev/myfi-api/pull/33) [`8439020`](https://github.com/omnidotdev/myfi-api/commit/84390200e7a5340d641e1bccb8750857007c247d) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL lists are now capped at 100 rows per request: a `first` or `last` over 100 is refused (fetch more with `after: pageInfo.endCursor`), and a list queried with neither returns its first 100 rows instead of the whole table. The query cost limit now prices every list at the rows it reads, including a `first` passed as a variable, which it used to count as one row; the default limit, previously unset (no cost limit when the env var is missing), is now 970,000.

- [#23](https://github.com/omnidotdev/myfi-api/pull/23) [`27bd3ae`](https://github.com/omnidotdev/myfi-api/commit/27bd3aebd389d9a1f10c59791eb6a37d700df67c) Thanks [@coopbri](https://github.com/coopbri)! - Deleting a workspace now deletes its MyFi books with everything in them. Before the books go, their bank connections are removed at Plaid, payroll connections are revoked at Gusto, and attached files and documents are deleted from storage. Deleting a book, or purging your books from a workspace, now releases those connections and files too, instead of leaving them behind

### Patch Changes

- [#29](https://github.com/omnidotdev/myfi-api/pull/29) [`a7cf5a6`](https://github.com/omnidotdev/myfi-api/commit/a7cf5a612a8ae6d61cbc062891b4b0102480d5fd) Thanks [@coopbri](https://github.com/coopbri)! - The production build now runs in production mode, so API errors no longer include internal details and GraphQL runs without development overhead

- [#31](https://github.com/omnidotdev/myfi-api/pull/31) [`4f28f5e`](https://github.com/omnidotdev/myfi-api/commit/4f28f5e18268e37c65fa0cef4cf451af7b84112d) Thanks [@coopbri](https://github.com/coopbri)! - AI categorization asks the model once more when its answer is blank, cut off, malformed, or names accounts outside the book's chart. Import categorization no longer saves such an answer (an unusable confidence can no longer auto-approve an entry, and a missing one no longer fails the import); the transaction stays uncategorized for review. An interactive suggestion that is still unusable after the retry answers with a clear message to try again

- [#30](https://github.com/omnidotdev/myfi-api/pull/30) [`12872ff`](https://github.com/omnidotdev/myfi-api/commit/12872ff15cdef5cc2001e19bf8bd4767bc88e765) Thanks [@coopbri](https://github.com/coopbri)! - Month-end close emails now link the pages they point to: the reports for a closed period, and for a blocked close, the reconciliation queue, the trial balance, and the Close page. The blocked email no longer says the close retries on its own; it says to close the period from the Close page once fixed.

- [`e5f274a`](https://github.com/omnidotdev/myfi-api/commit/e5f274acdc2ea7399c888a51ddbea20fff620b1e) Thanks [@coopbri](https://github.com/coopbri)! - Return a generic "not available yet" message when payroll connection is not provisioned, instead of naming internal configuration.

- [#35](https://github.com/omnidotdev/myfi-api/pull/35) [`71efe65`](https://github.com/omnidotdev/myfi-api/commit/71efe6552e676ffea792674702f4ccc559228672) Thanks [@coopbri](https://github.com/coopbri)! - Fix lists failing to load: the GraphQL cost limit fell back to a hardcoded default far below the intended limit when `GRAPHQL_MAX_COMPLEXITY_COST` is unset, so accounts, journal entries and reconciliation were refused once lists were priced by the rows they read

- [#32](https://github.com/omnidotdev/myfi-api/pull/32) [`7decfd5`](https://github.com/omnidotdev/myfi-api/commit/7decfd5a106466b9e13dd1f64e1db6fe2b030d0f) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL queries are no longer rejected as too expensive or too deep just for being written with fragments: a fragment now counts the same as the fields it selects

- [#21](https://github.com/omnidotdev/myfi-api/pull/21) [`ca08969`](https://github.com/omnidotdev/myfi-api/commit/ca08969d0ab02ae6d241651010029c64428b5106) Thanks [@coopbri](https://github.com/coopbri)! - Remove the unused generated create, update, and delete mutations from the GraphQL schema

  GraphQL is read-only (writes go through the REST API); the schema no longer lists mutations that were already refused.

- [#24](https://github.com/omnidotdev/myfi-api/pull/24) [`fabb218`](https://github.com/omnidotdev/myfi-api/commit/fabb218bfd9b5954c3f3b18e2fbebbb3696ed621) Thanks [@coopbri](https://github.com/coopbri)! - Fix the workspace deletion webhook answering 500 in production: the book access middleware reads every request body first, so the webhook now captures its raw body through its own parse hook

- [#26](https://github.com/omnidotdev/myfi-api/pull/26) [`ead8000`](https://github.com/omnidotdev/myfi-api/commit/ead8000e46fe560872ce94a064669e80a9161282) Thanks [@coopbri](https://github.com/coopbri)! - Fix the Mantle webhook rejecting every delivery from Vortex: it answered 500 because the request body was read after the book access middleware had consumed it, and it rejected invoice and payment events whose optional fields are null or whose amounts are decimal strings. Mantle invoices, payments, and credits now book into the workspace's ledger

- [#25](https://github.com/omnidotdev/myfi-api/pull/25) [`0feaf83`](https://github.com/omnidotdev/myfi-api/commit/0feaf83462874b094e688ce7b9706116c1fba234) Thanks [@coopbri](https://github.com/coopbri)! - Stop writing users' email addresses to the logs: email sends log only the recipient count and message id, by moving to `@omnidotdev/providers` v0.2.0.
