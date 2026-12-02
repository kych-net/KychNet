# KychNet Admin Design System

## Product surface

The admin is a fixed-viewport web app for operating the KychNet content site. Its information architecture follows GitHub: a global top bar, a grouped navigation sidebar, a contextual work header, and a dense work area. The Chenhun content theme supplies typography, palette, and the spectrum accent; it does not weaken familiar operating controls.

## Layout contract

- The document root never scrolls. `html`, `body`, `#root`, and `.app` are fixed to the viewport.
- Desktop uses a 56px global header, a 248px sidebar, and a 48px contextual header. The sidebar collapses to 72px and the preference persists locally.
- At 860px and below, the sidebar becomes a touch drawer with a backdrop. The work area remains one fixed viewport.
- Only the primary region of a pane scrolls. Navigation lists, tables, long forms, code editors, previews, logs, and modal bodies never gain a second nested scroller.
- Content and project workspaces use the full remaining height. Toolbars and save/commit bars stay visible while the editor or list scrolls internally.
- Settings section navigation becomes a native select on narrow screens, avoiding a horizontal tab scroller.

## Chenhun tokens

The source of truth is `src/styles.css`.

| Role | Light | Dark |
| --- | --- | --- |
| Canvas | `#f6f4f0` | `#0f1218` |
| Panel | `#ffffff` | `#171b22` |
| Text | `#26221e` | `#e8e5df` |
| Muted text | `#6f675e` | `#a19d96` |
| Border | `#e3ded6` | `#2b313b` |
| Accent | `#a84d0b` | `#f0ad55` |
| Danger | `#b42318` | `#ff9b8e` |
| Success | `#16703b` | `#7bdba0` |
| Warning | `#8a5a00` | `#f0bd63` |

The spectrum gradient is reserved for brand marks and active navigation indicators. LXGW WenKai Screen is used for headings and brand text; system UI faces carry dense operating copy; monospace faces carry code, paths, hashes, and measurements.

The existing `wuyu` and `caihong` skins remain available from the theme menu and share the same layout and component rules.

## Components

- Buttons use native button semantics, visible focus rings, hover/active/disabled states, and 42–44px touch targets on narrow screens.
- Tables use sticky headers, internal scrolling, horizontal overflow on small screens, and tabular numerals.
- Dialogs trap focus, close with Escape, restore focus, and become bottom sheets on mobile.
- The command palette supports recent commands, keyboard navigation, and `⌘/Ctrl+K`.
- Toasts are announced politely and stay clear of safe-area insets.

## Editor

- CodeMirror 6 provides syntax highlighting for Markdown, HTML/SVG, CSS, Typst, Wikidot, JavaScript/TypeScript, JSON, Rust, and YAML.
- Completion includes language-aware sources plus format-specific snippets and document words.
- The editor fills its pane and is the primary scroll region.
- Content preview synchronization is cursor-line based. Source headings map to rendered heading positions with interpolation; documents without headings fall back to cursor position in the source. Manual preview scrolling is never overridden by editor scroll events.
- Mobile content editing switches between tree, editor, and preview. Project files switch between directory and editor.

## Accessibility and motion

- All icon-only controls have accessible names.
- Focus is not removed from interactive elements.
- Motion is limited to state changes and respects `prefers-reduced-motion`.
- Scrollbars, selection, caret, completion menus, and focus rings follow the active theme.
