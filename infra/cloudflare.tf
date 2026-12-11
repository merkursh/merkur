# The merkur.sh zone. Records start as exact copies of what Namecheap served
# before the nameserver switch, DNS-only, so the switch changes nothing. The
# website and the Rybbit dashboard are proxied through Cloudflare; app.merkur.sh
# never is, so TLS for the app ends on the app host and nowhere else.

resource "cloudflare_zone" "merkur" {
  account = { id = var.cloudflare_account_id }
  name    = "merkur.sh"
  type    = "full"
}

locals {
  zone_id = cloudflare_zone.merkur.id
}

# The website, through Cloudflare, on the host with the app role.
resource "cloudflare_dns_record" "apex" {
  zone_id = local.zone_id
  name    = "merkur.sh"
  type    = "A"
  content = hcloud_server.nbg_1.ipv4_address
  ttl     = 1
  proxied = true
}

resource "cloudflare_dns_record" "www" {
  zone_id = local.zone_id
  name    = "www.merkur.sh"
  type    = "A"
  content = hcloud_server.nbg_1.ipv4_address
  ttl     = 1
  proxied = true
}

# The application server, reached directly: TLS ends in its host's Caddy.
resource "cloudflare_dns_record" "app" {
  zone_id = local.zone_id
  name    = "app.merkur.sh"
  type    = "A"
  content = hcloud_server.nbg_1.ipv4_address
  ttl     = 1
  proxied = false
}

resource "cloudflare_dns_record" "app_v6" {
  zone_id = local.zone_id
  name    = "app.merkur.sh"
  type    = "AAAA"
  content = hcloud_server.nbg_1.ipv6_address
  ttl     = 1
  proxied = false
}

# The Rybbit dashboard, through Cloudflare, on the host with the analytics role.
resource "cloudflare_dns_record" "analytics" {
  zone_id = local.zone_id
  name    = "analytics.merkur.sh"
  type    = "A"
  content = hcloud_server.nbg_1.ipv4_address
  ttl     = 1
  proxied = true
}

# Outbound mail through Resend.
resource "cloudflare_dns_record" "send" {
  zone_id = local.zone_id
  name    = "send.merkur.sh"
  type    = "CNAME"
  content = "send.forge.rmta.net"
  ttl     = 1
  proxied = false
}

resource "cloudflare_dns_record" "dkim" {
  zone_id = local.zone_id
  name    = "resend._domainkey.merkur.sh"
  type    = "TXT"
  content = "\"p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDL2udKwPEO52KR0pkXubRcITJw0DnlRGIw5m1Q6XOCUfLo56VrRXgQPvvukvQD8ZCSDZw4J8iRC7gwC7s5KXffKpMsKyjkseJK8e0QPRMk/CYVwALpS07rOsgKm5hzJotBpEJXJyHSSnePjxzkpWMfAGu+QPYhYBdZGsBBmQDfDwIDAQAB\""
  ttl     = 1
}

# The contact@merkur.sh mailbox, at Namecheap Private Email.
resource "cloudflare_dns_record" "mx" {
  for_each = toset(["mx1.privateemail.com", "mx2.privateemail.com"])

  zone_id  = local.zone_id
  name     = "merkur.sh"
  type     = "MX"
  content  = each.key
  priority = 10
  ttl      = 1
}

resource "cloudflare_dns_record" "spf" {
  zone_id = local.zone_id
  name    = "merkur.sh"
  type    = "TXT"
  content = "\"v=spf1 include:spf.privateemail.com ~all\""
  ttl     = 1
}

# A 2048-bit key is longer than one 255-byte TXT string, so it is two; a
# verifier joins them.
resource "cloudflare_dns_record" "privateemail_dkim" {
  zone_id = local.zone_id
  name    = "privateemail._domainkey.merkur.sh"
  type    = "TXT"
  content = "\"v=DKIM1;k=rsa;p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3CmSU2IxZxwSAVoG1HE1xSqSvyXX9Ag6zBH/TxYPw+PLrfasfw9u2Rcv03BpmeY2hA0p0c+ihMc3U+hYcgvgnRYLO6B7xn3J+yELxDkGPsQOsHqDvgY5qVfeEdJTCDnjnOxDq5W6jrghkZQWAJKmuTLQEMkuVQTdwV7XY3/LXGuqPoNTOMPT78PUUp/Wme\" \"BtD/LdWBYK+MZ6GacrIoOJikQHHX73S9aDrkQCBrIvKFX53hXQomRLCiv21A//E/oQMjxcHoqYXfzHHnDDDzmC0S0IyVq21I6EqhnUHvCL0A6dGXIrkyH8sp64RcOTWHsVIcrqowOj+yxjl4tHcyXoPwIDAQAB\""
  ttl     = 1
}

resource "cloudflare_dns_record" "dmarc" {
  zone_id = local.zone_id
  name    = "_dmarc.merkur.sh"
  type    = "TXT"
  content = "\"v=DMARC1; p=none;\""
  ttl     = 1
}

# The proxy serves the bytes the origins send: the site's pages carry a strict
# CSP, so nothing may rewrite a response on the way (email obfuscation, HTTPS
# rewrites, Rocket Loader, server-side excludes), and `curl merkur.sh/install`
# is a program, which a browser challenge would lock out. Cloudflare's DDoS
# mitigation applies whatever the security level.
locals {
  zone_settings = {
    ssl                      = "strict"
    min_tls_version          = "1.2"
    tls_1_3                  = "on"
    always_use_https         = "on"
    automatic_https_rewrites = "off"
    email_obfuscation        = "off"
    rocket_loader            = "off"
    server_side_exclude      = "off"
    browser_check            = "off"
    security_level           = "essentially_off"
    always_online            = "off"
    "0rtt"                   = "off"
  }
}

resource "cloudflare_zone_setting" "merkur" {
  for_each   = local.zone_settings
  zone_id    = local.zone_id
  setting_id = each.key
  value      = each.value
}

# Browsers get the origin's own `max-age`. Cloudflare's default raises anything
# lower to four hours, which kept a site page past the deploy that purged the
# assets it names.
resource "cloudflare_zone_setting" "browser_cache_ttl" {
  zone_id    = local.zone_id
  setting_id = "browser_cache_ttl"
  value      = 0
}

# A miss at an edge far from the host asks an upper tier near it, over
# Cloudflare's own connections, instead of opening one across the world to the
# origin; only the upper tier reaches the host.
resource "cloudflare_argo_tiered_caching" "merkur" {
  zone_id = local.zone_id
  value   = "on"
}

resource "cloudflare_tiered_cache" "merkur" {
  zone_id = local.zone_id
  value   = "on"
}

# The website's pages are cached at the edge for as long as the site's own
# `s-maxage` says (until the next deploy); Cloudflare would otherwise cache only
# its default file extensions. Deploy site purges the build's cache tag once the
# new build serves.
resource "cloudflare_ruleset" "cache" {
  zone_id = local.zone_id
  name    = "cache"
  kind    = "zone"
  phase   = "http_request_cache_settings"
  rules = [{
    description = "cache the website's pages by its own headers"
    expression  = "(http.host in {\"merkur.sh\" \"www.merkur.sh\"})"
    action      = "set_cache_settings"
    action_parameters = {
      cache    = true
      edge_ttl = { mode = "respect_origin" }
    }
  }]
}

data "cloudflare_account_api_token_permission_groups_list" "cache_purge" {
  account_id = var.cloudflare_account_id
  name       = "Cache Purge"
}

# The `site` GitHub environment's SITE_CLOUDFLARE_PURGE_TOKEN: purges this zone's
# cache and can do nothing else.
resource "cloudflare_account_token" "site_purge" {
  account_id = var.cloudflare_account_id
  name       = "merkur-site-purge"
  policies = [{
    effect            = "allow"
    permission_groups = [{ id = one(data.cloudflare_account_api_token_permission_groups_list.cache_purge.result).id }]
    resources         = jsonencode({ "com.cloudflare.api.account.zone.${local.zone_id}" = "*" })
  }]
}

output "zone_id" {
  value = local.zone_id
}

output "site_purge_token" {
  value     = cloudflare_account_token.site_purge.value
  sensitive = true
}
