# Providence Story — Visual Design System (`DESIGN.md`)

Covers the optional Providence Story add-on's client UI (`story/`). All values are 32-bit
`0xAARRGGBB` constants implemented in
[story/src/main/java/dev/providence/story/client/RpgUi.java](story/src/main/java/dev/providence/story/client/RpgUi.java).

## Color Tokens

### Surfaces
| Token | Hex (ARGB) | Usage |
| :--- | :--- | :--- |
| `BG_DEEP` | `0xF0171411` | Primary modal/dialogue warm obsidian backdrop |
| `BG_PANEL` | `0xEE211D19` | Charcoal oak inner panel / secondary surface |
| `BG_SURFACE` | `0xE62C2621` | Elevated quest cards, NPC cards |
| `BG_INSET` | `0xF212100E` | Recessed item slots, reply input well, portrait well |
| `BG_HUD` | `0xCC191613` | Translucent top-right objective HUD surface |

### Frame Bevels & Borders
| Token | Hex (ARGB) | Usage |
| :--- | :--- | :--- |
| `BORDER_OUTER` | `0xFF0B0907` | 1px outer pixel frame |
| `BEVEL_LIGHT` | `0xFF473E35` | Inner top/left highlight bevel |
| `BEVEL_SHADOW` | `0xFF13100D` | Inner bottom/right shadow bevel |
| `BORDER_SUBTLE` | `0xFF3A322A` | Dividers, inactive pill borders, scrollbar track |

### Brass & Amber Accents
| Token | Hex (ARGB) | Usage |
| :--- | :--- | :--- |
| `BRASS` | `0xFFE0A43B` | Corner studs, active underlines, accent buttons, primary bars |
| `BRASS_BRIGHT` | `0xFFF5C96B` | Hover outlines, bright gold text, active highlights |
| `BRASS_DARK` | `0xFF8C601D` | Pressed/shadow bevel on brass elements |
| `BRASS_TINT` | `0x33E0A43B` | Soft amber tint behind active pills/headers |

### Typography (Warm Parchment Ink)
| Token | Hex (ARGB) | Usage |
| :--- | :--- | :--- |
| `INK_PRIMARY` | `0xFFF5EFE2` | Titles, speaker names, active labels |
| `INK_BODY` | `0xFFD9D0C1` | Dialogue text, descriptions, chronicle entries |
| `INK_MUTED` | `0xFF9C9284` | Roles, subtitles, metadata, keybind hints |
| `INK_DISABLED` | `0xFF635B51` | Disabled button text, locked rows |

### Semantic Colors
| Token | Hex (ARGB) | Usage |
| :--- | :--- | :--- |
| `SUCCESS` (`SUCCESS_BG`) | `0xFF4ADE80` (`0x264ADE80`) | Positive bond pips, earned milestones |
| `DANGER` (`DANGER_BG`) | `0xFFF87171` (`0x26F87171`) | Insufficient funds, transaction error, negative mood/pips |
| `INFO` (`INFO_BG`) | `0xFF56C2E8` (`0x2656C2E8`) | Objective tracking (distance/arrow), timestamps |

## Shared Primitives (`RpgUi`)
- **`drawBeveledPanel(g, x, y, w, h, fill, accentTop)`** — outer 1px `BORDER_OUTER`, inner 1px top/left `BEVEL_LIGHT` & bottom/right `BEVEL_SHADOW`, optional 2px top accent bar, 2×2 `BRASS` corner studs.
- **`drawInsetWell(g, x, y, w, h, fill)`** — recessed slot/input/portrait frame with dark top/left shadow and warm bottom/right edge.
- **`drawPill(g, font, x, y, text, bg, border, fg)`** — compact status/tag chip (`11px` tall, `4px` horizontal padding).
- **`drawScrollbar(g, x, y, h, offset, visible, total)`** — 3px slim track + brass thumb when content overflows.
- **`drawNpcPortrait(...)`** — recessed warm-gradient bust frame rendering the live `StoryNpcEntity` tracking the mouse cursor (custom nameplate hidden in `try/finally`), with automatic 2D skin face+hat `blit` fallback.
- **`RpgButton` (`NORMAL | ACCENT | TAB | CHOICE | GHOST`)** — custom `AbstractButton` replacing vanilla Minecraft gray textures with tactile pixel-beveled states, hover sheen, `▸ ` choice caret, selected brass tab underline, and muted disabled state.

## Screen Specs
1. **`DialogueScreen` (Bottom JRPG Box)** — `min(520, w-24) × 126`, anchored `12px` from bottom; lower-half vignette only; `76×88` live 3D NPC portrait on left; overlapping brass speaker nameplate pill (`top - 11`); floating right-aligned `CHOICE` stack above the panel; compact recessed free-text reply bar (`EditBox` borderless + `ACCENT` Send button).
2. **`JournalScreen` (3-Tab Modal)** — `min(520, w-24) × min(310, h-24)`; `Act N` brass pill + earned milestone ribbon; tabs **`To do / Done`** (default; **TO DO** active-objective cards above a **DONE** checklist of the group's completed objectives and resolved beats — green check for objectives, gold check for beats, newest last, scrollbar and "Nothing to do right now." empty state), **`Cast & Bonds`** (2-col grid with `38×38` 3D busts + 5-pip bond meters), and **`Chronicle`** (diamond-bullet timeline + scrollbar). Opened with `J` or `/pvs journal`.
3. **`ShopScreen` (3-Col Card Grid)** — `min(536, w-20) × min(320, h-20)`; brass balance pill; `Buy`/`Sell` tabs, `x1`/`x5`/`x16` pills, icon-labeled category tabs; scrollable 3-column grid of tactile item cards (`24×24` recessed slot, item decorations, price tag, inline action button); status toast footer + rich hover tooltip. Opened from an NPC shopkeeper's dialogue (Shop button), `B`, or `/pvs shop [shopId]`.
4. **`ObjectiveHudOverlay` (Minimal Top-Right Line)** — `186px` wide, `18px` tall, `y = 52` when Xaero's Minimap is present else `10`; `320ms` ease-out cubic fade + 6px slide-in on updates; one line only: primary objective title (clipped to fit) in `INK_PRIMARY` plus right-aligned tracking in `INFO` (`↑ 142m`, `✦ Arrived!`, or `Dim: …`). No header, act number, description, secondary objectives, custom-waypoint row, keybind footer, or Xaero pill. Hidden while a screen, GUI or the debug overlay is open; `O` toggles it silently. Everything else lives in the Journal.

## Navigation (Xaero)
`XaeroWaypointBridge` (client-only, reflection-only, no compile-time dependency) mirrors the active objective plus any custom waypoint into the current shared Xaero `WaypointSet` with a `✦ ` name prefix. On each HUD sync it removes only its own prefixed entries and re-adds the current ones, so user waypoints are untouched and the markers show on the minimap, the full-screen world map and the waypoint list. When `xaeroworldmap` is loaded it calls `SupportMods.xaeroMinimap.requestWaypointsRefresh()`. With only the world map installed (no minimap) the bridge is a no-op.
