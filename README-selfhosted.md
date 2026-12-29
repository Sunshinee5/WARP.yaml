# Self-hosted embedded-panel build

This branch adds `_worker.selfcontained.js`: a build of `_worker.js` with the
`admin/` assets and `admin/ips.json` embedded in the Worker. It no longer depends
on the author's GitHub raw files at runtime.

Deploy from this branch with `wrangler.selfcontained.toml` after creating your own
KV namespace and setting the `ADMIN` secret. Do not commit real credentials.
