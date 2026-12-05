# Infrastructure

OpenTofu declares Merkur's Hetzner hosts, its Cloudflare zone and its Axiom organization. The
release installs software on the hosts (`deploy/service-hosts.json`); this directory owns the
machines, their addresses and firewalls, the `merkur.sh` DNS records, and everything in Axiom
that telemetry lands in and is watched from.

```sh
bash scripts/tofu.sh init
bash scripts/tofu.sh plan
bash scripts/tofu.sh apply
```

`scripts/tofu.sh` reads every credential from the macOS Keychain (account `merkur`):

| Keychain service | What |
| --- | --- |
| `hcloud` | Hetzner Cloud API token |
| `r2-state-access`, `r2-state-secret` | Cloudflare R2 keys for the state bucket alone |
| `cloudflare-api-token` | Cloudflare API token |
| `axiom-api-token` | Axiom advanced API token `merkur-opentofu`: create, read and update on datasets; create, read, update and delete on monitors, notifiers, dashboards, views, labels and API tokens; per dataset, ingest, query and virtual fields. Not delete on datasets, so no apply can drop data |
| `axiom-alert-email` | The address every monitor alerts, kept out of this public repository |
| `rybbit-edge-ingest-key` | Rybbit API key `merkur-site-edge`, which may only ingest: the site's edge Worker reports page views with it (`site-edge.tf`) |
| `tofu-state-passphrase` | Encrypts the state and plans |

State lives in the `merkur-infra-state` bucket in Cloudflare R2's EU jurisdiction, locked with
S3 lock files, and encrypted client-side with AES-GCM: the repository is public and state holds
secrets, so state never enters it. Losing the passphrase loses the state, not the
infrastructure; it can be re-imported. The bucket and its key are made by hand (OpenTofu cannot
create the bucket it keeps its own state in); the key is an account token scoped to that bucket,
whose id is the S3 access key and the SHA-256 of whose value is the secret.

`backups.tf` declares the backup bucket the hosts upload to (`deploy/backup`), its 30-day object
lock and 35-day expiry, and the hosts' write-only key. The backups are encrypted to an age key
whose private half is in the owner's Keychain as `merkur-backup-age-identity` and nowhere else;
keep an offline copy beside the release seed's, because without it no backup can be read.

A running server is never rebuilt by a plan: its image, first-boot configuration, initial SSH
keys and primary IPs are creation inputs (`ignore_changes`), because the edge's public URL and
the server's `STUN_SERVERS` name its addresses.

## Axiom

`axiom.tf`, `axiom-monitors.tf` and `axiom-dashboards.tf` declare the whole organization except
Axiom's own sample and integration dashboards. Change these objects here, never in Axiom's UI:
every one OpenTofu manages carries the `opentofu` label where Axiom allows one, the next apply
overwrites an edit made in the UI, and anything without the label was made by hand.

- **Datasets** `mercury` (traces and logs), `mercury-metrics` and `mercury-perf` (browser
  profiling rows), with `prevent_destroy`.
- **Views** in `axiom/views/`, one file each, named by the file. Queries start from a view
  instead of repeating its filter: `mercury-production`, `mercury-production-server` and
  `mercury-production-edge` scope the `mercury` dataset to production and to one service. Axiom
  has no views over metrics datasets, and a view cannot read another view.
- **Monitors** in `axiom/monitors/`, one file each: name, meaning, interval, range, operator,
  threshold, and an `apl` or `mpl` query. Every monitor emails the address in
  `axiom-alert-email` through the `Owner email` notifier.
- **Dashboards** in `axiom/dashboards/`, one JSON document each, keyed by uid in
  `axiom-dashboards.tf`. Axiom returns a document as compact JSON with sorted keys, so the file
  passes through `jsonencode(jsondecode(…))` and stays readable.
- **Ingest tokens** `merkur-server-ingest` (all three datasets) and `merkur-edge-ingest`
  (`mercury` and `mercury-metrics`), each write-only. `bash scripts/tofu.sh output -raw
  axiom_server_token` is the server's `AXIOM_TOKEN`; `… axiom_edge_token` is the edge's
  `MERKUR_EDGE_OTLP_TOKEN` (`deploy/README.md`).

A monitor or dashboard query names spans, logs and metrics the code emits, so a change that
renames one changes the queries that name it in the same commit. `bun run check:axiom` checks
every query against the producers' declarations and every declared metric against a chart or
its entry in `axiom/metric-coverage.json`; a monitor reading `mercury` past the production
views states why in `all_environments` (`docs/observability.md`).

To change an object: edit its file, run `bun run check:axiom`, then `bash scripts/tofu.sh
plan` and `apply`, and read the changed dashboard or monitor in Axiom. Axiom has no
test-notification call; a new notifier is proven by a temporary monitor that always fires and
the delivery in `GET /v2/monitors/{id}/history`.

The Axiom provider is not signed in OpenTofu's registry; `.terraform.lock.hcl` pins its hashes.
