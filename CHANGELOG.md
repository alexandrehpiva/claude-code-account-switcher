# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0]

Initial public release.

### Added

- Account registry: register, list, inspect and discover Claude Code accounts, each with its own configuration directory.
- Usage meter: measures the 5 h window and the weekly window per account.
- Launcher: starts Claude Code under a chosen account, with a working folder per account.
- Hot swap through the vault: switches the default credential slot between accounts using the macOS Keychain, with a journal and undo.
- Auto-swap: unattended swaps driven by a schedule or by a Claude Code limit hook, with thresholds and reservations.
- Smart swap algorithm: picks the account with the best headroom by comparing the measured windows.
- Version guard: checks new Claude Code versions before you rely on them.
- Notifications through the WhatsApp Agent Assistant when it is installed; everything works without it.

