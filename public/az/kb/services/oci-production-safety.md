# OCI production safety — 2026-12-08

Operator-approved mandatory rules for all agents:
- Existing primary website infrastructure is a separate production system. Never repoint, overwrite or remove existing SSH aliases, credentials, DNS records or services based on age or naming assumptions.
- The recovered Riyadh Frappe host is independent. Add distinct SSH aliases (oci3-u/a/r/f) only after checking conflicts, actual target identity and key compatibility. Preserve existing connections across Windows and both WSL users.
- Before any write, verify exact resource identity and scope from actual evidence. Fail closed on mismatch; make targeted changes only. Commands must be safe even when executed directly without line-by-line operator review.
- No disk clones, snapshots, backups or additional disks for the recovered environment under current operator instructions. No deletion, authentication reset, subscription change or paid resource creation without explicit authorization. Data is the priority.
- Free-first, pay with growth. Verify actual billing and shared entitlements rather than treating service limits as free allowances. Production adoption follows the trial ending 2027-01-08 and verification of application health and costs.
- Current status: original volume boot succeeded; application health, SSH access from all three environments and post-launch billing remain unverified.

This is a public-safe operational policy; sensitive infrastructure identifiers and credentials are deliberately excluded.
