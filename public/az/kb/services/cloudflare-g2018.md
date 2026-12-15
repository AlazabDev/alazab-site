# G2018 — سجل البنية التحتية واستعادة البريد
Date: 2026-12-08 (Africa/Cairo)
Source: operator-provided Cloudflare dashboard, WHOIS, DNS export, PowerShell output, Migadu API diagnostics and confirmed Gmail delivery.

## Identity and services
G2018 is the operator's historical Cloudflare account alias. DNS zones: alazab.store and ai-azab.co. Registrar of ai-azab.co: Spaceship, Inc. Registration date 2026-07-31; expiry 2027-07-31; transfer lock clientTransferProhibited; DNSSEC unsigned at inspection. Account login identity, resource identifiers and credential values are intentionally excluded from this public record.

## DNS incident and recovery
Azure subscription disabled/read-only; attempted DNSSEC creation failed. Public DNS returned SERVFAIL/REFUSED for NS, SOA, A, AAAA, MX, TXT, CAA and DNSKEY. Delegation moved to dayana.ns.cloudflare.com and tadeo.ns.cloudflare.com. Both authoritative servers responded with matching SOA serial 2422176083 at initial check. Initial MX/TXT absent; subsequently Cloudflare export dated 2026-12-08 01:00:06 showed all 18 intended user records (A 1, MX 2, CNAME 6, TXT 5, SRV 4), plus managed SOA and two NS. CNAME/A DNS-only. No further deletion or import required. MX aspmx1.migadu.com priority 10 and aspmx2.migadu.com priority 20; SPF v=spf1 include:spf.migadu.com -all; three Migadu DKIM CNAMEs; DMARC quarantine; verification TXT; autoconfig and four mail SRV records. Legacy cps CNAME and asuid.cps TXT retained pending service retirement.
Migadu domain active, send/receive/access true; diagnostics status ok for verify, nameservers, SPF, MX, DKIM. Admin mailbox active; send/receive/IMAP enabled. Gmail external delivery test AZ-DNS-20261208-01 sent and recipient confirmed receipt. Mail recovery RESOLVED — VERIFIED. Azure dependency for email removed; outbound delivery not separately tested. Registrar transfer and DNSSEC remain pending.

## R2 product images
Custom domains https://products.alazab.store and https://img.alazab.store reported Active/Enabled, minimum TLS 1.2. Public development URL enabled, not production endpoint. Bucket name, object count, storage size and mapping of local S3 credentials to account remain unverified. Do not disable existing URLs before dependency review.

## Credential registry (public-safe operational policy)
Windows environment inventory supplied by operator; names only, no values. 30 Machine, 7 User, 37 Process entries as reported (count to be independently reconciled if needed). Credentials are referenced from existing environment, not recreated or requested again unless necessary. Exact account login, complete credential inventory, private identifiers and secret values belong in protected storage, not public web root. Cloudflare token active but zone access failed with 9109 and DNS records access failed with 10000; token scope/account mapping not resolved. No API-based deletion performed.

## Documentation protocol
Record verified evidence, decisions, changes, blockers and next steps in knowledge store at end of every technical session and at meaningful milestones. Separate operator-provided facts from direct tool verification. Preserve working production resources. Public knowledge only contains publish-safe information; private operational data requires protected storage.