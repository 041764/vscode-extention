# Changelog

All notable changes to this extension are documented here.

## [0.1.1] - 2026-11-28

### Changed

- Extension id renamed to `comment-translator-llw`; `comment-translator` is
  already taken on the Marketplace.

## [0.1.0] - 2026-11-28

### Added

- Translate all comments in a file or only the selected lines.
- Anthropic Messages and OpenAI Chat Completions gateways (your own CPA).
- Insert-below, in-place replace, and read-only preview modes.
- Marker-tagged translations that are skipped on re-runs and removable in one command.
- ~40 languages handled by a built-in comment scanner that skips strings, regexes and template literals.
- Secure API key storage in VS Code SecretStorage.
- Connection test command, retries with backoff, and an output log channel.
