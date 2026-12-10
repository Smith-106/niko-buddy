---
name: Niko Buddy — Paper Ink Studio (书卷宣纸)
description: Calm parchment, charcoal-ink, and seal-cinnabar editorial writing studio design system for long-form fiction workspaces.
colors:
  parchment-canvas: "oklch(0.942 0.015 84)"
  ivory-sheet: "oklch(0.980 0.008 86)"
  wash-sidebar: "oklch(0.922 0.016 83)"
  stone-pill: "oklch(0.902 0.016 83)"
  parchment-selected: "oklch(0.888 0.020 82)"
  hairline-rule: "oklch(0.858 0.015 82)"
  charcoal-ink: "oklch(0.245 0.016 68)"
  slate-ink: "oklch(0.450 0.016 70)"
  seal-cinnabar: "oklch(0.465 0.108 32)"
  seal-cinnabar-hover: "oklch(0.415 0.112 31)"
  seal-cinnabar-ink: "oklch(0.985 0.006 85)"
  vermilion-danger: "oklch(0.495 0.175 26)"
  pine-success: "oklch(0.540 0.115 152)"
  pine-success-ink: "oklch(0.410 0.100 152)"
  ochre-warning: "oklch(0.640 0.125 72)"
  ochre-warning-ink: "oklch(0.430 0.100 64)"
  indigo-info: "oklch(0.520 0.100 232)"
  indigo-info-ink: "oklch(0.420 0.095 232)"
typography:
  headline:
    fontFamily: "\"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans SC\", \"Segoe UI\", sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  title:
    fontFamily: "\"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans SC\", \"Segoe UI\", sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
    lineHeight: 1.4
    letterSpacing: "0em"
  body:
    fontFamily: "\"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans SC\", \"Segoe UI\", sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.65
    letterSpacing: "0em"
  label:
    fontFamily: "\"Microsoft YaHei UI\", \"PingFang SC\", \"Noto Sans SC\", \"Segoe UI\", sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "0em"
rounded:
  sm: "0.45rem"
  md: "0.6rem"
  lg: "0.75rem"
  xl: "1.05rem"
  pill: "9999px"
spacing:
  xs: "0.25rem"
  sm: "0.5rem"
  md: "1rem"
  lg: "1.5rem"
  xl: "2rem"
components:
  button-primary-pill:
    backgroundColor: "{colors.seal-cinnabar}"
    textColor: "{colors.seal-cinnabar-ink}"
    rounded: "{rounded.pill}"
    padding: "0.5rem 1.25rem"
  button-primary-pill-hover:
    backgroundColor: "{colors.seal-cinnabar-hover}"
    textColor: "{colors.seal-cinnabar-ink}"
    rounded: "{rounded.pill}"
    padding: "0.5rem 1.25rem"
  button-outline-pill:
    backgroundColor: "{colors.ivory-sheet}"
    textColor: "{colors.charcoal-ink}"
    rounded: "{rounded.pill}"
    padding: "0.5rem 1.125rem"
  paper-sheet:
    backgroundColor: "{colors.ivory-sheet}"
    textColor: "{colors.charcoal-ink}"
    rounded: "{rounded.xl}"
    padding: "1.5rem"
  nav-item-active:
    backgroundColor: "{colors.parchment-selected}"
    textColor: "{colors.charcoal-ink}"
    rounded: "{rounded.md}"
    padding: "0.5rem 0.75rem"
  icon-medallion:
    backgroundColor: "{colors.stone-pill}"
    textColor: "{colors.charcoal-ink}"
    rounded: "{rounded.pill}"
    size: "2rem"
---

# Design System — Paper Ink Studio (书卷宣纸)

## Overview

**Creative North Star**: *The Ink-Wash Writer's Desk (书卷宣纸 · 墨韵写作台)*.

Niko Buddy's visual language prioritizes long-session literary serenity, effortless wayfinding, and quiet editorial authority. Rather than sterile white admin tables or dark cybernetic dashboards, surfaces step gently from warm parchment (`--background`) to elevated ivory paper sheets (`--card`), anchored by deep charcoal ink (`--foreground`) and punctuated sparingly by seal cinnabar (`--primary`). Every screen operates in **Operate / Read** mode: controls disappear into the task until needed, and structure comes from generous spacing, tonal stepping, and crisp `1px` hairlines rather than nested bordered boxes.

## Colors

Niko Buddy uses semantic **OKLCH** tokens defined in `src/index.css`. All themes (`:root` light, `.paper-ink`, `.eye-care`, `.dark`, `.deep-blue`) share the same semantic token names so every studio component adapts cleanly without hardcoded color classes.

| Role | Token | `.paper-ink` Value | Usage |
| :--- | :--- | :--- | :--- |
| Canvas | `--background` | `oklch(0.942 0.015 84)` | Studio workspace backdrop |
| Rail / Nav | `--sidebar` | `oklch(0.922 0.016 83)` | Primary & secondary navigation rails |
| Paper Sheet | `--card` | `oklch(0.980 0.008 86)` | Elevated main reading/editing sheets and right rail cards |
| Soft Neutral | `--secondary` / `--muted` | `oklch(0.902 0.016 83)` | Icon medallions, subtle pills, table headers |
| Active Surface | `--accent` | `oklch(0.888 0.020 82)` | Selected category pills and hover fills |
| Hairline Rule | `--border` / `--input` | `oklch(0.858 0.015 82)` | `1px` dividers and calm sheet edges |
| Primary Ink | `--foreground` | `oklch(0.245 0.016 68)` | Headings, prose, and primary controls (>12:1 on canvas) |
| Secondary Ink | `--muted-foreground` | `oklch(0.450 0.016 70)` | Descriptions, metadata, timestamps (≥5.5:1 AA) |
| Seal Cinnabar | `--primary` | `oklch(0.465 0.108 32)` | Single primary CTA pill & active underline indicator only |
| Primary Button Ink | `--primary-foreground` | `oklch(0.985 0.006 85)` | Text on `--primary` (>6.3:1 AA) |
| Semantic Status | `--success-foreground`, `--warning-foreground`, `--destructive`, `--info-foreground` | Tuned warm-compatible OKLCH | Status badges and inline diagnostic messages (always paired with explicit label/icon) |

## Typography

- **Single unified Chinese-first sans stack**: `"Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", "Segoe UI", sans-serif` — keeps CJK characters, Latin terms, and numerals visually unified across Windows/macOS.
- **Two weights only**: `400` (regular body/labels) and `600` (headings/active navigation). Avoid synthetic `500` weight on YaHei.
- **Fixed rem product scale** (tight `1.125–1.25` ratio):
  - Page sheet headline: `text-lg` / `text-xl` (`1.125rem–1.25rem`, `font-semibold`)
  - Tile / section title: `text-[15px]` (`0.9375rem`, `font-semibold`)
  - Body / prose: `text-sm` (`0.875rem`, `leading-relaxed`, `65–75ch` measure)
  - Metadata / labels / tabular counters: `text-xs` (`0.75rem`, `tabular-nums`)
- **No eyebrow/kicker labels above headings**: Let the heading carry its own hierarchy without decorative uppercase micro-labels.

## Layout

All major studio workspaces adopt the **Three-Zone Progressive Editorial Shell** (`EditorialStudioShell`):

1. **Left Category Rail (`w-44`–`w-48`, collapsible on narrow screens)**:
   - Flat list of view categories with gentle rounded-md active fill (`bg-accent text-foreground font-semibold`), no heavy borders.
   - Always starts with an **Overview** entry followed by focused domain categories.
2. **Center Ivory Paper Sheet (`flex-1 min-w-0`)**:
   - Single elevated `bg-card` container (`rounded-2xl border border-border/75 elevation-1 p-5 sm:p-6`) sitting on the warm `--background` canvas.
   - Overview mode uses a **2-column hairline-divided grid** (`EditorialOverviewGrid`) with crisp `1px` horizontal rules between rows — never 8 individually boxed mini-cards.
   - Drilling into a category focuses the center sheet cleanly on that category's editor with a calm "Back to Overview" affordance.
3. **Right Action & Status Rail (`w-64`–`w-72` at `xl:`, stacking smoothly below on narrower panes)**:
   - Separated stacked ivory paper cards (`p-4 sm:p-5`):
     - Top card: current workspace status summary + **one full-width seal-cinnabar pill CTA**.
     - Lower card(s): secondary utility summary (export, validation, batch recovery) + **outline pill CTA**.

## Elevation & Depth

- **Tonal layering first**: `--sidebar` → `--background` → `--card` creates natural depth without dark borders.
- **Soft warm-ink shadows only** via existing `@utility elevation-1 / elevation-2 / elevation-3` tokens (zero raw Tailwind `shadow-sm/md/lg/xl` utilities):
  - `.paper-ink` `--soft-shadow-sm`: `0 1px 2px oklch(0.26 0.02 68 / 6%), 0 2px 8px oklch(0.26 0.02 68 / 4%)`
  - `.paper-ink` `--soft-shadow-md`: `0 3px 10px oklch(0.26 0.02 68 / 8%), 0 6px 20px oklch(0.26 0.02 68 / 5%)`
  - `.paper-ink` `--soft-shadow-lg`: `0 6px 18px oklch(0.26 0.02 68 / 10%), 0 12px 32px oklch(0.26 0.02 68 / 7%)`
- **Atmospheric ink-wash watermark**: In `.paper-ink` mode, `.editorial-studio-canvas` applies subtle translucent ink-wash mountain silhouettes tucked into outer corners (inline SVG background, zero text overlap, zero motion).

## Shapes

- **Paper Sheets & Rail Cards**: `rounded-2xl` (`1rem`) with subtle `1px` hairline borders (`border-border/75`).
- **Action Buttons in Studio Rails**: Pill geometry (`rounded-full`) to distinguish human commitments from tabular inputs (`rounded-lg`).
- **Category Nav Items**: `rounded-lg` soft highlight fills without outer border lines.
- **Icon Medallions**: `h-8 w-8 rounded-full bg-secondary/80` housing uniform `1.5px`-stroke `lucide-react` icons (`h-4 w-4`).

## Components

- **`EditorialStudioShell`** (`src/components/ui/editorial-studio-shell.tsx`): Three-zone responsive workspace container (left category rail + center ivory paper sheet + right action rail).
- **`EditorialCategoryNav`**: Accessible vertical category selector (`aria-current="page"` / `aria-pressed`) with warm selected pill fill and optional subtle count.
- **`EditorialOverviewGrid`**: 2-column hairline-divided directory grid inside a paper sheet (medallion icon + title + 1–2 line muted description + subtle right arrow `→` that nudges `2px` on hover in `150ms ease-out`).
- **`EditorialRailCard`**: Compact status/action card for the right rail with heading icon, calm explanation, and pill CTA slot.
- **Form Controls & Inline Confirmations**: Maintain full `default / hover / focus-visible / active / disabled / error` states; destructive actions use inline `role="alertdialog"` confirmations (never `window.confirm`).
- **Browser Surfaces**: Selection (`::selection`), custom scrollbars (`.subtle-scroll`), and `focus-visible` rings inherit `--primary` and `--ring` across all themes.

## Do's and Don'ts

### Do
- Keep primary seal-cinnabar (`bg-primary text-primary-foreground`) limited to the primary action and active navigation accent.
- Separate major sections inside a paper sheet with `divide-y divide-border/70` hairlines and generous vertical rhythm (`gap-5` / `py-4`).
- Preserve WCAG 2.2 AA contrast (`>= 4.5:1`) for all text and muted descriptions across all 6 themes (`system`, `paper-ink`, `light`, `dark`, `deep-blue`, `eye-care`).
- Pair every status color with explicit text or icon semantics.

### Don't
- **Never nest bordered cards inside bordered cards** (avoid box-in-box visual noise).
- **Never place uppercase kicker/eyebrow labels above headings**.
- **Never use thick colored `border-left` / `border-right` strips** on cards, list items, or callouts.
- **Never hardcode raw Tailwind color scales** (`amber-500`, `emerald-600`, `slate-400`, etc.), raw `shadow-sm/md/lg`, or low-contrast text opacity (`text-muted-foreground/50`).
- **Never rely on modals** when inline progressive editing or category drill-down serves the task cleanly.
