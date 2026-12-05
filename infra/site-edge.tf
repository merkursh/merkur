# The edge in front of merkur.sh: a Worker that passes every request on to the
# cache and the site unchanged and counts page views and links out from the
# requests alone (apps/site/edge), so the website runs no analytics in the
# visitor's browser. `scripts/tofu.sh` builds the module before every run.

locals {
  site_edge_module = "${path.module}/.build/site-edge.js"
}

resource "cloudflare_workers_script" "site_edge" {
  account_id         = var.cloudflare_account_id
  script_name        = "merkur-site-edge"
  main_module        = "site-edge.js"
  content_file       = local.site_edge_module
  content_sha256     = filesha256(local.site_edge_module)
  compatibility_date = "2026-12-01"
  bindings = [
    {
      name = "RYBBIT_ORIGIN"
      type = "plain_text"
      text = "https://analytics.merkur.sh"
    },
    {
      # The site's number in Rybbit, which its trusted ingestion takes.
      name = "RYBBIT_SITE_ID"
      type = "plain_text"
      text = "1"
    },
    {
      name = "RYBBIT_INGEST_KEY"
      type = "secret_text"
      text = var.rybbit_edge_ingest_key
    },
  ]
}

# Fails open: past the free plan's daily Worker requests the site is served
# without the count, never refused. The provider has no field for it, so it
# was set once through the API (`request_limit_fail_open`). An edit that
# keeps the route keeps it; a route OpenTofu replaces needs it set again.
resource "cloudflare_workers_route" "site_edge" {
  zone_id = local.zone_id
  pattern = "merkur.sh/*"
  script  = cloudflare_workers_script.site_edge.script_name
}

# Hashed assets and fonts are never a visit: a route without a script keeps the
# Worker, and its per-request cost, off them.
resource "cloudflare_workers_route" "site_edge_skip" {
  for_each = toset(["merkur.sh/assets/*", "merkur.sh/fonts/*"])
  zone_id  = local.zone_id
  pattern  = each.value
}
