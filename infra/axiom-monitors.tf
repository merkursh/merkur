# Axiom's monitors, one file each in axiom/monitors/: its name, what it means
# when it fires, how often it runs over how long a range, its threshold, and its
# APL (`apl`) or MPL (`mpl`) query. A query names spans, logs and metrics the
# code emits, so a change that renames one changes its monitors in the same
# commit (docs/observability.md).

locals {
  axiom_monitors = {
    for file in fileset("${path.module}/axiom/monitors", "*.yaml") :
    trimsuffix(file, ".yaml") => yamldecode(file("${path.module}/axiom/monitors/${file}"))
  }
}

resource "axiom_monitor" "monitor" {
  for_each         = local.axiom_monitors
  name             = each.value.name
  description      = try(each.value.description, null)
  type             = "Threshold"
  apl_query        = try(each.value.apl, null)
  mpl_query        = try(each.value.mpl, null)
  interval_minutes = each.value.interval_minutes
  range_minutes    = each.value.range_minutes
  operator         = each.value.operator
  threshold        = each.value.threshold
  notifier_ids     = [axiom_notifier.owner_email.id]
  labels           = [axiom_label.opentofu.id]

  # One alert when a check crosses the threshold, resolved when it falls back.
  alert_on_no_data                 = false
  notify_by_group                  = false
  notify_every_run                 = false
  resolvable                       = false
  skip_resolved                    = false
  trigger_from_n_runs              = 1
  trigger_after_n_positive_results = 0
  compare_days                     = 0
  tolerance                        = 0
  delay                            = 0

  depends_on = [axiom_view.view]
}

import {
  for_each = {
    "background-worker-failures"                  = "OdcItL0FR5DpsXTEBn"
    "bad-opt-in-link-reports"                     = "VIJAsDRzizsKAtTnBH"
    "box-provisioning-failures"                   = "Bvt0SXawoNb9FsgulU"
    "browser-failure-reports-spike"               = "Njw5fUEsAY5PMZZtJC"
    "daemon-control-delivery-failures"            = "oTGieFBlghokDgtZjz"
    "daemon-control-delivery-latency"             = "9oPL1qtalg9keylYTw"
    "daemon-http-identity-proof-refusals"         = "62pYbXesQuXWDlObrn"
    "display-resync-rate"                         = "uJ8HG3gxVvtWMAnVh6"
    "edge-certificate-rotation-failed"            = "eNTKXWJdhsS3Gaz2WS"
    "edge-half-paired-sessions-pruned"            = "L6UcE4hMFi85VPo81x"
    "edge-handshake-and-preface-failures"         = "761McbV9uDOOrukCzg"
    "edge-pending-pool-full"                      = "oIzDIKyiMPHbcYJmKp"
    "edge-registration-publish-failures"          = "z96RmBHxwYKKEaRlfA"
    "edge-session-pumps-failed-to-settle"         = "lmHAlAqj1yXWbxb8Oh"
    "edge-telemetry-stopped-arriving"             = "YM9s87hRwUcOWZ4TIb"
    "failed-sign-in-spike"                        = "NP4zgJ69CxRowe05vV"
    "link-rtt-report-maxima-p95"                  = "DZ832VyxO1PV8uuRHJ"
    "observed-per-input-ack-latency-p95"          = "8Dwspbik2fspwpR2l0"
    "rate-limiter-degraded"                       = "aE1WkG176BtzJSgc8Y"
    "redis-operation-failures"                    = "GFnZonFcEa08qYqyPl"
    "redis-operation-latency-p95"                 = "PH918xEqjx8rdEh2lS"
    "refresh-token-reuse-detected"                = "0OBrvPvktxHs2pjqmE"
    "reported-direct-upgrade-selection-collapsed" = "04GWUVkUVE5Ltzegqz"
    "route-failures"                              = "2EP7Ta4Azkj7GJXMYk"
    "server-5xx-responses"                        = "qNA3yLcMO5Gbm3Swln"
    "session-request-failure-rate"                = "A88FXXAXmRFAwKVVlw"
    "session-request-latency-p95"                 = "dG4XbXoCVBiREGrhC8"
    "tail-sampling-evictions-process-lifetime"    = "vc88aHVDlhzQUFHogo"
    "telemetry-ingest-latency-p95"                = "Ihgt6HagwIhpVGVCqw"
    "telemetry-relay-forward-failures"            = "hZwISApcfdXhZVOTDT"
    "telemetry-stopped-arriving"                  = "erTQiLmo4iRm8nH2h7"
    "trace-ingest-volume-spike"                   = "b2SKwxItlZAOWmLk7Y"
  }
  to = axiom_monitor.monitor[each.key]
  id = each.value
}
