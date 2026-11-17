# Merkur's Axiom dashboards, one JSON document each in axiom/dashboards/, keyed
# by the dashboard's stable uid. Like the monitors, their queries name what the
# code emits and change with it. Axiom's sample and integration dashboards are
# Axiom's own and stay out of this file.

locals {
  axiom_dashboards = {
    "auth-and-security"        = "387ccf02-9e68-41b0-a0ac-1cfcf2ecdbb7"
    "browser-profiling"        = "10964e59-7411-4b25-aeaa-c6eec2cc7e57"
    "cross-signal-correlation" = "62b54de2-e5f3-4cbc-9a90-4903c21d648e"
    "daemon-dataplane"         = "68b865be-09ec-4aa3-9792-4ec20316f63a"
    "edge-relay"               = "74954dde-7e9f-4414-8742-dfcfef8c6ccd"
    "golden-signals"           = "2f7cf7e9-e4c1-4541-a5bd-4623b00734e7"
    "interactive-latency"      = "742be16b-9634-479e-977b-e1e5fb43645e"
    "server-health"            = "9dbe28ff-4f47-4ab1-8426-5c8eee58d731"
  }
}

resource "axiom_dashboard" "dashboard" {
  for_each = local.axiom_dashboards
  uid      = each.value
  # Axiom returns the document as compact JSON with sorted keys, which is what
  # jsonencode writes, so the readable file never shows as a change.
  dashboard  = jsonencode(jsondecode(file("${path.module}/axiom/dashboards/${each.key}.json")))
  labels     = [axiom_label.opentofu.id]
  depends_on = [axiom_view.view]
}

import {
  for_each = local.axiom_dashboards
  to       = axiom_dashboard.dashboard[each.key]
  id       = each.value
}
