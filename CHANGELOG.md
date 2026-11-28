# Changelog

All notable changes to this extension are documented here.

## [0.3.0] - 2026-11-28

### Added

- Python (and friends) docstrings are translated. A triple-quoted string that
  is a standalone statement counts as a docstring; a triple-quoted value in an
  assignment, argument or dict does not.
- Multi-line docstrings keep their shape: the translation is re-emitted as one
  docstring, not one per line.

### Fixed

- Re-running a translation no longer translates the previous result again.
  Without markers the extension now detects an inserted line by script change
  (Latin original + CJK translation and vice versa) and skips that comment run.

## [0.2.0] - 2026-11-28

### Changed

- Inserted translations no longer carry a `[translated]` marker by default, so
  the file stays clean. `Remove Inserted Translations` now requires turning
  `insertMarker` on; otherwise it explains that editor undo is the way back.
- Consecutive comment lines with no blank line between them are merged into a
  single paragraph and get one translation below the last line, instead of one
  translation per line. Controlled by `mergeAdjacentComments`.

### Fixed

- Replace mode now replaces the whole comment run, so merged paragraphs collapse
  into one translated comment instead of leaving stray lines behind.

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
