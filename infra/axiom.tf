# The Axiom organization Merkur's telemetry lands in: its datasets, the views
# queries start from, the notifier monitors alert, and the ingest tokens the
# hosts send with. Monitors are in axiom-monitors.tf, dashboards in
# axiom-dashboards.tf. Every object here carries the `opentofu` label where
# Axiom allows one, so anything in the organization without it was made by
# hand and is drift; change these objects here, never in Axiom.

resource "axiom_label" "opentofu" {
  name        = "opentofu"
  color       = "teal"
  description = "Managed by infra/ in the merkur repository. Change it there; an edit in Axiom is overwritten by the next apply."
}

# How long Axiom keeps logs, traces, metrics and performance reports: the
# "up to about 30 days" the privacy policy states for them
# (apps/web/public/legal/privacy.html). Axiom deletes older data itself.
locals {
  axiom_retention_days = 30
}

# A dataset holds the data itself, so no plan may replace or delete one.
resource "axiom_dataset" "mercury" {
  name                 = "mercury"
  kind                 = "axiom:events:v1"
  edge_deployment      = "cloud.eu-central-1.aws"
  labels               = [axiom_label.opentofu.id]
  use_retention_period = true
  retention_days       = local.axiom_retention_days

  lifecycle {
    prevent_destroy = true
  }
}

resource "axiom_dataset" "mercury_metrics" {
  name                 = "mercury-metrics"
  kind                 = "otel:metrics:v1"
  edge_deployment      = "cloud.eu-central-1.aws"
  labels               = [axiom_label.opentofu.id]
  use_retention_period = true
  retention_days       = local.axiom_retention_days

  lifecycle {
    prevent_destroy = true
  }
}

resource "axiom_dataset" "mercury_perf" {
  name                 = "mercury-perf"
  kind                 = "axiom:events:v1"
  edge_deployment      = "cloud.eu-central-1.aws"
  labels               = [axiom_label.opentofu.id]
  use_retention_period = true
  retention_days       = local.axiom_retention_days

  lifecycle {
    prevent_destroy = true
  }
}

# Every monitor alerts the owner by email. The address is a Keychain item, kept
# out of this public repository.
resource "axiom_notifier" "owner_email" {
  name = "Owner email"
  properties = {
    email = {
      emails = [var.axiom_alert_email]
    }
  }
}

# A view is a named query that other queries read like a dataset; the file name
# is its name. Views cannot read other views, and metrics datasets have none.
locals {
  axiom_views = {
    for file in fileset("${path.module}/axiom/views", "*.yaml") :
    trimsuffix(file, ".yaml") => yamldecode(file("${path.module}/axiom/views/${file}"))
  }
}

resource "axiom_view" "view" {
  for_each    = local.axiom_views
  name        = each.key
  description = each.value.description
  apl_query   = each.value.apl
  depends_on  = [axiom_dataset.mercury, axiom_dataset.mercury_perf]
}

# The hosts' ingest tokens: each may only write, and only to the datasets its
# service sends to (docs/observability.md). `scripts/tofu.sh output -raw
# axiom_server_token` and `… axiom_edge_token` hand them to the host.
resource "axiom_token" "server" {
  name        = "merkur-server-ingest"
  description = "The application server's traces, logs, metrics and profiling rows (AXIOM_TOKEN)."
  dataset_capabilities = {
    (axiom_dataset.mercury.name)         = { ingest = ["create"] }
    (axiom_dataset.mercury_metrics.name) = { ingest = ["create"] }
    (axiom_dataset.mercury_perf.name)    = { ingest = ["create"] }
  }
}

resource "axiom_token" "edge" {
  name        = "merkur-edge-ingest"
  description = "The edge relay's traces, logs and metrics (MERKUR_EDGE_OTLP_TOKEN)."
  dataset_capabilities = {
    (axiom_dataset.mercury.name)         = { ingest = ["create"] }
    (axiom_dataset.mercury_metrics.name) = { ingest = ["create"] }
  }
}

output "axiom_server_token" {
  value     = axiom_token.server.token
  sensitive = true
}

output "axiom_edge_token" {
  value     = axiom_token.edge.token
  sensitive = true
}

import {
  to = axiom_dataset.mercury
  id = "mercury"
}

import {
  to = axiom_dataset.mercury_metrics
  id = "mercury-metrics"
}

import {
  to = axiom_dataset.mercury_perf
  id = "mercury-perf"
}

import {
  for_each = toset(["mercury-product", "mercury-errors", "mercury-edge-warn", "perf-input", "perf-display"])
  to       = axiom_view.view[each.key]
  id       = each.key
}
