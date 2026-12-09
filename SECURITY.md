# Security Policy

## Supported versions

Only the latest released minor version receives security fixes.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**. Include the affected version, what you observed, steps to reproduce and the impact you expect. Do not include real tokens or Keychain contents.

## Disclosure timeline

- Acknowledgement within 5 business days.
- An initial assessment (accepted, needs information, or declined with reasons) within 14 days.
- Fix or mitigation targeted within 90 days of the report, sooner for critical issues.
- Coordinated disclosure: a security advisory and a release are published together, and the reporter is credited unless they prefer otherwise.

## Threat model summary

`cca` manages credentials of several Claude Code accounts on one macOS machine.

- Credentials live in the macOS Keychain; the registry on disk holds only metadata, never tokens.
- Hot swap copies credentials between Keychain items on the same machine. `cca` itself makes no network calls; usage is measured by running Claude Code.
- Secrets are never printed, logged or passed on command lines.
- Notifications (when the WhatsApp Agent Assistant is installed) carry status text only, never credentials.
- Out of scope: an attacker who already runs code as your user or has unlocked your Keychain.

The full description is in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).
