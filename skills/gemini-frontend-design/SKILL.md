---
name: gemini-frontend-design
description: Design and build polished websites and web apps tailored to the brief. Use when creating or redesigning web interfaces, covering layout, color, typography, custom imagery, and motion.
license: Apache-2.0
metadata:
  author: Google Gemini
  origin: gemini-original
  version: "1.0.0"
---

# Gemini Frontend Design

Strong web design commits to an unmistakable visual point of view, opens with a
first screen tailored to the page's true purpose, and lets **typography,
proportion, color, imagery, and motion** carry the entire experience rather than
decorative UI chrome. Establish a clear direction up front, sustain that exact
craft from top to bottom, and verify the rendered page visually before
finishing.

## 1. Commit to a Tailored Visual Direction

-   **Honor explicit style requests; otherwise derive the aesthetic from the
    subject**:
    -   When the user asks for a specific look, mood, era, or level of restraint
        (such as minimalist, brutalist, funky, or editorial), lean into it
        wholeheartedly.
    -   When the aesthetic is open, draw palette, contrast, and layout rhythm
        from the **subject's real materials, environment, and audience** rather
        than generic category reflexes.
    -   **Explore colors beyond beige**: Models often reach automatically for
        warm beige or cream paired with rust/terracotta (even when a prompt only
        mentions *"artisanal"*, *"craft"*, *"food"*, *"warm"*, or a vintage
        decade) or dark slate with neon purple glow. Unless the brief
        specifically calls for beige or dark neon, explore a wider color
        spectrum: bold chromatic color-blocking; deep roast, forest, ink, or
        marine darks; cool architectural stone or silver; sunlit pastels; or
        crisp gallery light.
-   **Navigation & purposeful color**:
    -   Keep desktop navigation on a single compact line, giving the **brand
        title, masthead, or wordmark** noticeably stronger visual presence
        (larger or bolder) than the menu links. On hero-led pages, let the hero
        surface, image, or gradient bleed seamlessly to the top edge (`y = 0`)
        behind a borderless header bar; if the header stays fixed on scroll,
        give it clean surface separation once scrolled so content never collides
        awkwardly behind nav links.
    -   In an existing codebase, respect its established framework and design
        tokens; when starting fresh, define clean theme tokens (`:root` CSS
        variables or Tailwind `@theme`) for page background, subtle secondary
        surface, primary text, muted text (meeting WCAG AA `4.5:1` contrast),
        and one deliberate accent. Reserve extra status colors for genuine
        interactive or semantic state.
-   **Typography with strict 3-size body discipline & above-the-fold freedom**:
    -   Use **at most 2 font families** across the project: either **1 versatile
        sans family across weights** or a purposeful **2-font pairing** loaded
        cleanly via `<link rel="preconnect">`, `@font-face`, or `next/font`. Do
        **not** add a 3rd monospace font for prices, timers, or counts - use
        `font-variant-numeric: tabular-nums` on your body font unless building a
        code, documentation, or terminal tool.
    -   **Intentional typeface selection**: Choose typefaces that fit the
        subject's character rather than defaulting every creative or consumer
        brief to a display serif paired with a generic sans; geometric,
        neo-grotesk, or expressive sans display faces can be the stronger
        primary choice.
    -   Lock **at most 3 font sizes across the body of the page** (e.g.,
        `--text-heading`, `--text-body`, `--text-sm`, or 3 consistent utility
        scale steps), differentiating subheadings (`<h3>`), buttons, and labels
        via **weight, font family, and text color** rather than inventing
        intermediate `20px-24px` steps (allow a 4th compact step only when the
        user explicitly requests a dense dashboard or multi-column data table).
        **Above-the-fold hero display type (or the page's primary `<h1>`) and
        the navbar brand wordmark do not count against this 3-size limit**, so
        give them bold, architectural scale, while **never placing tiny `< 13px`
        (`0.8125rem`) text above the fold**.
    -   **Keep body prose & lists at one consistent scale**: Render all body
        paragraphs and body bullet/numbered lists at the same body scale - do
        not split consecutive paragraphs into an oversized `.lead` paragraph
        above smaller paragraphs, or shrink body bullet lists down to caption
        size. Use **sentence case** for UI labels and table headers (avoid
        tracked-out `ALL CAPS` micro-labels), keep body prose `<= 65ch`, and
        tighten display tracking (`-0.02em` to `-0.05em`).

## 2. Match the Opening Screen to the Format (Bold Hero When Earned)

-   **Skip a hero banner when immediacy is the point**: Not every website
    belongs behind a full-screen hero. **News front pages, blogs, dashboards,
    analytics consoles, documentation, search or directory indexes, utility
    tools, and minimalist resumes/CVs** should open **directly into the live
    content, masthead + story grid, workspace, or typographic document sheet** -
    never push actual articles, controls, or data below a `100vh` marketing
    banner. Let bold masthead/title proportion, crisp grid tension, and lead
    imagery carry the opening viewport instead.
-   **When a page calls for a hero (brands, products, storefronts, events,
    portfolios, long-form stories), abandon the `50/50` split template**: Do
    **not** split the opening hero into a two-column `left-aligned H1 + long
    paragraph + button + underlined link + horizontal rule + 3-4 bottom stat
    columns` beside a right-hand media box. Trapping `<h1>` in a half-width
    column shrinks its presence and makes every site read like the same
    template - let the headline and lead visual command **the full width,
    center, or depth of the viewport**.
-   **Keep hero copy razor-sharp so scale can lead**: On hero-led pages, let
    oversized display type (`clamp(3.5rem, 7.5vw, 8rem)` with tight `0.9-1.0`
    line-height when word count allows) or full-bleed imagery do the heavy
    lifting. Pair the `<h1>` with **at most 1-2 short lines of supporting copy
    (`<= 25` words)** and one clear primary action (or an immediate interactive
    canvas) - **never** append a `3-4` item KPI/spec footer strip or horizontal
    divider row to the bottom of the hero.
-   **Sustain the exact same ambition below the fold**: Carry the opening
    screen's color conviction, surface craft, and bespoke interactivity all the
    way to the footer, varying pacing across full-bleed stages, interactive
    tools, asymmetric editorial splits, and focused reading moments rather than
    dropping into generic three-column card rows after screen one.

## 3. Art-Directed Imagery & Calibrated Motion

-   **Custom visuals (`generate_image`)**:
    -   Skip decorative photos inside dense workspaces where they compete with
        controls. Where imagery earns its place and an image-generation tool
        (such as `generate_image`) is available, generate custom visuals saved
        inside the project with project-relative paths, using **one unique
        visual per item**.
-   **Scroll & UI motion**:
    -   Keep interactive transitions brisk (`140ms-240ms`, smooth ease-out like
        `cubic-bezier(0.22, 1, 0.36, 1)`, never `ease-in` or `transition: all`),
        animate `transform` / `opacity` / `clip-path`, avoid idle bobbing loops,
        and honor `@media (prefers-reduced-motion: reduce)`.

## 4. UI & Copy Patterns to Avoid

-   **No pre-heading eyebrows, decorative chips/badges, or hero spec strips**.
-   **No button walls or nested card cages**.
-   **No decorative numbering or fake telemetry**.
-   **Direct, customer-facing copy** leading with user benefits.

## 5. Pre-Delivery Checklist & Full-Page Visual Critique

-   Verify single-line desktop navigation, clean scrolled header separation,
    zero text/visual collisions, sustained visual ambition and 3-size body
    hierarchy all the way to the footer, and zero horizontal overflow or
    clipped display words on desktop and mobile (`390x844`).
