# Changelog

## 1.3.0 — Compatibility and diagnostics

- Added categorized egress failures, bounded configurable server quotas and traffic exhaustion reporting. Existing DNS pinning and public-address rules remain enabled.
- Added an independent stop-loading action, main-frame loading/status tracking and a direct-browser option with explicit privacy warning.
- Added isolated-world external link guard and best-effort external navigation notification; no host application handoff.
- Added optional per-session PulseAudio/Ogg Opus streaming, disabled by default; live playback requires local validation.
- Added strict TypeScript check command, corrected HTTP header typing and preserved existing development dependencies.
- Added regression coverage for external links, diagnostics, quota exhaustion, audio-disabled mode and session authorization.
- WebRTC, download support, production worker isolation and unrestricted navigation testing remain outstanding. Website verification is not bypassed.

## 1.2.0 — Display and browsing reliability

- Added adaptive connection-hint quality selection, manual quality presets, bounded viewport and high-DPI rendering.
- Render decoded bitmaps at their native resolution and map input to CSS coordinates.
- Improved frame decoding, resize synchronization, pointer/keyboard release and session expiration handling.
- Added optional address-bar search providers and aggregate network/stream diagnostics.
- Added connection-attempt rate limits, preserving DNS pinning, temporary profiles and existing access checks.
- Added regression tests for display bounds, pointer mapping, search, quality and network limits.
- Website verification remains controlled by destination sites.

## 1.1.0 — Interface redesign

- Replaced the marketing-style homepage with a single address field, small ghost identity and on-demand utilities.
- Removed the header, slogan, feature strip, sample links, and footer.
- Introduced a flat charcoal, coral and violet palette, custom ghost mark, and restrained interaction animations.
- Reduced the browser toolbar and moved history, bookmarks, viewport mode, fullscreen and session status into the tools menu.
- Preserved the existing proxy backend and session behavior.

## 1.0.0 — Initial implementation

- Added animated landing page and original vector ghost branding.
- Added remote Chromium browsing, streaming, navigation and interactive viewer.
- Added isolated sessions, address validation, DNS pinning, limits, cleanup and cookie-based session ownership.
- Added history, bookmarks, desktop/mobile views, fullscreen, snapshot export, URL copying and session controls.
- Added unit/API tests, optional browser integration tests, and deployment/security documentation.
