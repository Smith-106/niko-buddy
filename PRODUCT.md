# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Long-form fiction authors, web-novel serialists, and book editors working on multi-chapter manuscripts (tens to hundreds of chapters) inside a desktop Tauri 2 + React writing studio (Niko Buddy). They work across extended daily drafting, world-building, character tracking, chapter review, and full-book revision sessions.

## Product Purpose

Deliver a calm, writer-first long-form novel studio where authors plan world lore, maintain strict canon consistency across chapters, draft and revise prose with AI assistance under a Draft-first safety contract, and optimize entire manuscripts against verifiable quality gates.

## Positioning

Unlike generic chat wrappers or form-heavy admin dashboards, Niko Buddy combines a local-first canon/memory engine (`.novel/` truth sources, 13-layer world blueprint, character state tracking, deterministic continuity & book-rule checks, six-dimension literary review, and whole-book quality gate optimization) with a serene **Paper Ink Studio (书卷宣纸)** editorial workspace that keeps writers in literary flow while preserving strict operational precision.

## Operating Context

- Desktop window primary viewports: `1280×800` to `1920×1080` (with responsive narrow-pane fallback down to `960px` and mobile/drawer adaptation).
- Extended reading and writing sessions (2–6+ hours/day) where glare reduction, tonal restraint, clear hierarchy, and rapid scanability directly determine creative stamina.
- Bilingual UI (`zh-CN` primary, `en` full key parity verified by `scripts/check-consistency.mjs`).
- Local-first Tauri 2 shell + React 19 + Tailwind CSS v4 + OKLCH semantic tokens.

## Capabilities and Constraints

- **Single runtime truth source**: `.novel/status.json` is the sole session runtime state contract; `.novel/world-blueprint.json` is the sole world blueprint truth source (`saveWorldBlueprint` single-writer); formal chapters live under `wiki/chapters/`.
- **Draft-first safety boundary**: AI-generated or revised prose always lands in draft artifacts first and only writes to formal chapters after explicit human confirmation with disk-conflict protection.
- **Immutable gate priority**: `Consistency (P0) > Anti-AI (P1) > Quality (P2)`.
- **Theme compatibility**: Existing themes (`system`, `light`, `dark`, `deep-blue`, `eye-care`) and the new flagship `paper-ink` ("书卷宣纸") theme must coexist cleanly with zero regressions on visual equivalence, elevation tokens, or a11y guards.
- **Progressive workspace evolution**: Upgrade visual design system and key studio workspaces incrementally without replacing the desktop shell or breaking existing contracts and test IDs.

## Brand Commitments

- Product name: **Niko Buddy** (Chinese long-form writing studio).
- Visual north star: **书卷宣纸 · 墨韵写作台 (Paper Ink Studio)** — warm parchment canvas, elevated ivory paper surfaces, charcoal-ink typography, and restrained seal-cinnabar accent reserved strictly for primary actions and active navigation cues.
- Voice: calm, editorial, writer-respecting, concise; controls state exact actions, and errors explain both the cause and recovery path.

## Evidence on Hand

- Theme & design token stylesheet: `src/index.css`
- Theme switching & persistence: `src/lib/theme-utils.ts`, `src/lib/project-store.ts`, `src/components/layout/title-bar.tsx`, `src/components/layout/icon-sidebar.tsx`, `src/components/layout/command-palette.tsx`, `src/components/settings/sections/interface-section.tsx`
- Target upgraded studio surfaces:
  - World Library: `src/components/novel/world-library-view.tsx`, `src/components/novel/world-library-widgets.tsx`
  - Character Workstation: `src/components/novel/character-workstation-view.tsx`
  - Review Center & Book Optimization: `src/components/review/review-center-view.tsx`, `src/components/layout/review-center-sidebar-panel.tsx`, `src/components/novel/book-optimization-panel.tsx`, `src/components/novel/book-optimization-policy-card.tsx`, `src/components/novel/book-optimization-draft-list.tsx`
- Visual & consistency guards: `src/components/ui/p2-visual-equivalence.spec.tsx`, `scripts/check-consistency.mjs`

## Product Principles

1. **Calm editorial flow over engineering clutter**: Separate browsing/reading surfaces from secondary status and action controls; eliminate nested bordered boxes in favor of tonal layering and hairline dividers.
2. **Progressive disclosure**: Present a structured overview portal first, letting writers drill into focused category workspaces without losing context.
3. **One unmistakable primary action**: Reserve the seal-cinnabar accent for the single primary action per view and active navigation cues; keep secondary actions as soft outline pills.
4. **Honest states & Draft-first trust**: Loading, empty, corrupt, unassessed, and conflict states are always explicit, actionable, and never disguised as passing or empty.

## Accessibility & Inclusion

- Target standard: **WCAG 2.2 AA** across all themes (`>= 4.5:1` for body and muted text, `>= 3:1` for large headings and UI controls).
- Full keyboard accessibility (`focus-visible` ring, roving `tabindex` where appropriate, Escape to close dialogs/confirmations).
- Full `prefers-reduced-motion: reduce` support and zero reliance on color alone to communicate status.
