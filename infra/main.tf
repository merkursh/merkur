# Merkur's infrastructure: the Hetzner hosts, the Cloudflare zone and the Axiom
# organization.
#
# Run it through `scripts/tofu.sh`, which reads every credential from the
# macOS Keychain. State lives in Cloudflare R2 (EU jurisdiction), encrypted
# client-side, because the repository is public and state holds secrets.
terraform {
  required_version = ">= 1.10"

  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "~> 1.52"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.12"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "~> 4.0"
    }
    axiom = {
      source  = "axiomhq/axiom"
      version = "~> 1.9"
    }
  }

  backend "s3" {
    bucket                      = "merkur-infra-state"
    key                         = "merkur.tfstate"
    region                      = "auto"
    endpoints                   = { s3 = "https://562c6d031f1a5828df411c499318392b.eu.r2.cloudflarestorage.com" }
    use_path_style              = true
    use_lockfile                = true
    skip_credentials_validation = true
    skip_region_validation      = true
    skip_requesting_account_id  = true
    skip_metadata_api_check     = true
    skip_s3_checksum            = true
  }

  encryption {
    key_provider "pbkdf2" "state" {
      passphrase = var.state_passphrase
    }
    method "aes_gcm" "state" {
      keys = key_provider.pbkdf2.state
    }
    state {
      method   = method.aes_gcm.state
      enforced = true
    }
    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
}

provider "hcloud" {
  token = var.hcloud_token
}

provider "cloudflare" {
  api_token = var.cloudflare_api_token
}

provider "axiom" {
  api_token = var.axiom_api_token
}
