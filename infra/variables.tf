variable "state_passphrase" {
  description = "Encrypts the state and plans; Keychain service `tofu-state-passphrase`."
  type        = string
  sensitive   = true
}

variable "hcloud_token" {
  description = "Hetzner Cloud API token; Keychain service `hcloud`."
  type        = string
  sensitive   = true
}

variable "cloudflare_api_token" {
  description = "Cloudflare API token; Keychain service `cloudflare-api-token`."
  type        = string
  sensitive   = true
}

variable "axiom_api_token" {
  description = "Axiom advanced API token that manages the organization; Keychain service `axiom-api-token`."
  type        = string
  sensitive   = true
}

variable "axiom_alert_email" {
  description = "Where Axiom monitors send alerts; Keychain service `axiom-alert-email`, kept out of this public repository."
  type        = string
  sensitive   = true
}

variable "cloudflare_account_id" {
  description = "The Cloudflare account holding the merkur.sh zone."
  type        = string
  default     = "562c6d031f1a5828df411c499318392b"
}

variable "rybbit_edge_ingest_key" {
  description = "Rybbit API key `merkur-site-edge`, ingest only, that the site's edge Worker reports with; Keychain service `rybbit-edge-ingest-key`."
  type        = string
  sensitive   = true
}
