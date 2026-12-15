---
"@omnidotdev/myfi-api": patch
---

Someone who leaves a workspace now loses its books straight away. Opening, listing or changing a book takes current membership of the workspace the book belongs to, so access shared with a person ends when they leave, even if their grant is still on record. Their grants on the workspace's books are also removed when the workspace reports them gone, and an hourly check removes any that were missed (it needs `AUTHZ_API_URL` and `AUTHZ_SERVICE_KEY`). A book whose only owner left is now owned by the workspace's owners and admins, so its records are never stranded; a book that still has an owner stays private to the people it was shared with
