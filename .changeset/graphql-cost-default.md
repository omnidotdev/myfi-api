---
"@omnidotdev/myfi-api": patch
---

Fix lists failing to load: the GraphQL cost limit fell back to a hardcoded default far below the intended limit when `GRAPHQL_MAX_COMPLEXITY_COST` is unset, so accounts, journal entries and reconciliation were refused once lists were priced by the rows they read
