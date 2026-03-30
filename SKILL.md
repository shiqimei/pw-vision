---
name: pw-vision
description: Vision-driven browser automation — mouse/keyboard coordinates first, powered by Playwright. Use for "open a website", "fill a form", "click a button", "take a screenshot", "test web app", "scrape data", "automate browser", or any task requiring programmatic web interaction.
allowed-tools: Bash(pw:*),Bash(bun:*)
---

# pw-vision: Coordinates-First Browser Automation

Every interaction flows through viewport coordinates. The agent sees the page via screenshots, reads element positions from JSON output, and acts via `mouse`/`keyboard` APIs. No CSS selectors needed for most interactions.

## How It Works

`screenshot` is the primary command — it captures the page AND returns coordinates for all primary interactive elements (buttons, inputs, major links) in JSON:

```bash
PW=$SKILL/scripts/pw
SID=$($PW launch)

$PW $SID navigate https://example.com

# screenshot returns image + primary element coordinates
$PW $SID screenshot page.png
# → { "screenshot": "page.png", "primary": [
#      { "selector": "input[name='q']", "tag": "input", "text": null, "cx": 479, "cy": 72 },
#      { "selector": "button[type='submit']", "tag": "button", "text": "Search", "cx": 720, "cy": 72 }
#   ]}

# Read cx,cy from the JSON — then click/type at those coordinates
$PW $SID mouse click 479 72        # click the search input
$PW $SID keyboard type "hello"     # type into it
$PW $SID mouse click 720 72        # click search button

$PW $SID close
```

**The coordinates come from JSON, not from looking at the image.** The image has a coordinate grid overlay for human debugging, but the agent should always use the `primary` array from the JSON output. Visual coordinate estimation is unreliable (30-100px errors).

## The Interaction Loop

```
1. SCREENSHOT  → get image + JSON with primary element coords
2. OBSERVE     → look at screenshot to understand page state
3. READ COORDS → find target element in the JSON `primary` array, read its cx/cy
4. ACT         → mouse click cx cy, then keyboard type/press
5. goto 1
```

For elements NOT in the `primary` list (secondary links, tabs, footer items):
```
3b. LOCATE    → locate "selector" to get exact coords for one element
               → locate "selector" --screenshot path.png to also get a crosshair image
```

## Mouse API

All interaction happens at viewport coordinates:

```bash
$PW $SID mouse click <x> <y> [button]  # Click (left/right/middle)
$PW $SID mouse dblclick <x> <y>        # Double-click
$PW $SID mouse move <x> <y>            # Move / hover (triggers hover menus)
$PW $SID mouse down [button]            # Press and hold
$PW $SID mouse up [button]              # Release
$PW $SID mouse wheel <deltaY> [deltaX]  # Scroll (positive = down)
$PW $SID hovershot <x> <y> [path] [ms]  # Hover → wait → screenshot (single level)
$PW $SID hovermenu <x1,y1> <x2,y2> ... [--click] [--wait <ms>] [--screenshot-dir <dir>]
                                        # Navigate entire cascading menu chain in one call
```

## Keyboard API

Types at whatever element currently has focus:

```bash
$PW $SID keyboard type <text>           # Type with 50ms keystroke delay
$PW $SID keyboard press <key>           # Press key (Enter, Escape, Tab, Control+a)
$PW $SID keyboard down <key>            # Hold key
$PW $SID keyboard up <key>              # Release key
$PW $SID keyboard inserttext <text>     # Insert without key events (fast)
```

## Locating Elements

### Primary elements — already in screenshot output

`screenshot` auto-labels primary interactive elements (buttons, inputs, clickable divs) with `(cx,cy)` on the image, and returns their coords in the `primary` JSON array. For most interactions, this is all you need.

### Secondary elements — use `locate`

One command replaces `inspect`, `measure`, `measureall`, and `annotate`:

```bash
# Find one element's coords (searches all frames automatically)
$PW $SID locate "a:has-text('Settings')"
# → { "x": 1200, "y": 50, "w": 60, "h": 30, "cx": 1230, "cy": 65, "frame": "..." }

# Find one element + crosshair screenshot
$PW $SID locate "a:has-text('Settings')" --screenshot target.png
# → { "screenshot": "target.png", "cx": 1230, "cy": 65, ... }

# All interactive elements as JSON
$PW $SID locate
# → [{ selector, tag, text, cx, cy, frame, ... }, ...]

# All elements + annotated screenshot with numbered badges
$PW $SID locate --screenshot all.png
# → { screenshot, legend: [{ n, selector, text, cx, cy }, ...] }
```

Searches **all frames** — iframes, portals, teleported elements — returns viewport-absolute coordinates. Also detects `cursor:pointer` elements (hover menus, clickable divs).

---

## Command Reference

### Navigation

```bash
$PW $SID navigate <url>               # Go to URL
$PW $SID refresh                      # Reload
$PW $SID back / forward               # History navigation
$PW $SID close                        # Close session
```

### Screenshot & Capture

```bash
$PW $SID screenshot <path>            # Viewport screenshot + primary element coords (JSON)
$PW $SID fullscreenshot <path>        # Full-page screenshot (no annotations)
$PW $SID burst <count> [delayMs] [prefix]  # Rapid sequential screenshots
$PW $SID diff <img1> <img2> [output]  # Pixel diff between two screenshots
```

### Selector-Based Interaction (fallback)

When coordinates aren't practical (form filling with known selectors, React inputs):

```bash
$PW $SID click <selector>             # Click by CSS selector
$PW $SID clicktext <text>             # Click by visible text
$PW $SID fill <selector> <text>       # Fill input directly
$PW $SID reactfill <selector> <value> # Fill React-controlled input
$PW $SID type <selector> <text>       # Click, clear, type with keystrokes
$PW $SID clear <selector>             # Clear input
$PW $SID select <selector> <value>    # Select dropdown by value
$PW $SID selectlabel <selector> <label>  # Select dropdown by label
$PW $SID dblclick <selector>          # Double-click
$PW $SID focus <selector> / blur      # Focus management
$PW $SID hover <selector>             # Hover
$PW $SID press <key> / tab            # Key press shortcuts
$PW $SID scrolldown [px] / scrollup [px]  # Scroll page
$PW $SID scrollinside <selector> [px] # Scroll within element
$PW $SID clickwatch <sel> <text> <img> [ms]  # Click + watch for toast
```

### Inspection

```bash
$PW $SID inspect [selector]           # Interactive elements with selectors + rects
$PW $SID html <selector>              # Outer HTML
$PW $SID find <text>                  # Find elements by text
$PW $SID formstate [selector]         # Form field values + validation
$PW $SID activeelement                # Currently focused element
$PW $SID gettext / getvalue / getattr # Read element content
$PW $SID isvisible / isenabled / count # Check state
$PW $SID title / url                  # Page metadata
```

### JavaScript

```bash
$PW $SID evaluate 'expression'        # Run JS
$PW $SID evaluate -b <base64>         # Base64-encoded JS
echo 'code' | $PW $SID evaluate --stdin  # JS from stdin
```

### Wait

```bash
$PW $SID waitfor <selector> [ms]      # Wait for element (default: 10s)
$PW $SID wait <ms>                    # Pause
$PW $SID watchfor <text> <img> [ms]   # Watch for text, screenshot when found
```

### Tabs & Frames

```bash
$PW $SID tabs / newtab [url] / switchtab <i> / closetab [i]
$PW $SID frame <selector> / mainframe
```

Note: `locate` handles iframes automatically. `frame` is only needed for selector-based commands.

### State & Storage

```bash
$PW $SID statesave <path>             # Save cookies + localStorage + URL
$PW $SID stateload <path>             # Restore state
$PW $SID cookies [clear | set '<json>']
$PW $SID localstorage [clear | set <k> <v> | get <k>]
```

### Dialog & Viewport

```bash
$PW $SID dialog [accept|dismiss|ignore]   # Configure or read dialogs
$PW $SID viewport <width> <height>        # Set viewport size
```

### Batch & Flow

```bash
$PW $SID batch 'cmd1 ;; cmd2 ;; ...' [prefix]   # Multi-command with auto-screenshots
$PW $SID saveflow <name> 'cmd1 ;; cmd2 ;; ...'   # Record command sequence
$PW $SID replay <flow.json> [prefix]              # Replay saved flow
```

---

## Launch Configuration

```bash
$PW launch                                        # Default: headed, 1440x900
$PW launch --headless                              # Headless mode
$PW launch --executable-path /path/to/chrome       # Custom browser
$PW launch --viewport 1920x1080                    # Custom viewport
$PW launch --session-dir ./reports                 # Artifacts directory
```

Environment variables: `PW_EXECUTABLE_PATH`, `PW_HEADLESS=1`, `PW_VIEWPORT=WxH`

---

## Common Patterns

### Login Flow

```bash
$PW $SID navigate https://app.com/login
$PW $SID screenshot login.png
# JSON primary: [{ text: null, tag: "input", cx: 400, cy: 200 }, { tag: "input", type: "password", cx: 400, cy: 260 }, { text: "Sign In", cx: 400, cy: 320 }]

$PW $SID mouse click 400 200             # click email input (from primary[0].cx/cy)
$PW $SID keyboard type "$USERNAME"
$PW $SID mouse click 400 260             # click password input (from primary[1].cx/cy)
$PW $SID keyboard type "$PASSWORD"
$PW $SID mouse click 400 320             # click submit (from primary[2].cx/cy)
$PW $SID waitfor ".dashboard" 10000
$PW $SID statesave auth.json             # save for reuse
```

### Cascading / Hover Menus

Multi-level hover menus (ERP, admin panels) where each hover reveals a submenu. Use `hovermenu` to navigate the entire chain in one atomic call — no risk of menus collapsing between round-trips:

```bash
# First: screenshot to see the top-level menu and get coords
$PW $SID screenshot menu.png
# primary: [{ text: "销售管理", cx: 80, cy: 250 }, ...]

# If you know all waypoints upfront, navigate + click in one call:
$PW $SID hovermenu 80,250 350,230 600,220 --click --screenshot-dir screenshots/menu
# Returns screenshots at each level + primary elements discovered:
# { levels: [
#     { level: 1, waypoint: {x:80,y:250}, screenshot: "level-1.png", primary: [{text:"订单管理", cx:350, cy:230},...] },
#     { level: 2, waypoint: {x:350,y:230}, screenshot: "level-2.png", primary: [{text:"xmst500 订单维护", cx:600, cy:220},...] },
#     { level: 3, waypoint: {x:600,y:220}, action: "click", screenshot: "level-3.png", primary: [...] }
# ]}
```

The mouse moves in an **L-shaped path** (horizontal first, then vertical) between waypoints to stay within menu trigger zones — diagonal movement would cross menu boundaries and collapse them.

**When you don't know the full path upfront**, discover step by step:

```bash
# Step 1: screenshot → find top menu coords in JSON
$PW $SID screenshot menu.png

# Step 2: hover first level → discover submenu items
$PW $SID hovershot 80 250 submenu1.png
# Read new primary[] to find next waypoint coords

# Step 3: hover second level → discover sub-submenu
$PW $SID hovershot 350 230 submenu2.png
# Read new primary[] for final target

# Step 4: click target
$PW $SID mouse click 600 220
```

### Cross-Frame Elements

`locate` resolves viewport-absolute coords across all iframes automatically:

```bash
$PW $SID locate "button.inside-iframe"
# → { cx: 140, cy: 370, frame: "https://iframe-origin.com/..." }
$PW $SID mouse click 140 370             # click directly, no frame switching needed
```

### Drag and Drop

```bash
$PW $SID locate ".draggable"              # → { cx: 100, cy: 200 }
$PW $SID locate ".drop-target"            # → { cx: 500, cy: 200 }
$PW $SID mouse move 100 200
$PW $SID mouse down
$PW $SID mouse move 500 200
$PW $SID mouse up
```

### Overlay Bypass (Appsmith, Retool)

When mouse clicks hit an overlay instead of the target:
```bash
$PW $SID evaluate 'document.querySelector("button.submit").click()'
```

### React Inputs

```bash
$PW $SID reactfill "input[name='title']" "New Value"
```

### Visual Diff

```bash
$PW $SID screenshot before.png
# ... action ...
$PW $SID screenshot after.png
$PW $SID diff before.png after.png changes.png
# → { diffPixels, totalPixels, similarity }
```

---

## Script Interfaces

| Script | Purpose |
|--------|---------|
| `scripts/setup.ts` | Create timestamped session folder |
| `scripts/generate-report.ts` | XLSX test report with embedded screenshots |
| `scripts/validate-results.ts` | Validate test results have screenshots |
