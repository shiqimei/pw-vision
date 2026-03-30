#!/usr/bin/env bun
/**
 * Long-running Playwright HTTP server.
 * Holds browser + page in memory. Commands are fast HTTP POST requests.
 * Writes session info (port) to .sessions/<id>.json
 *
 * Config via env vars or argv (after sessionId and sessionDir):
 *   PW_EXECUTABLE_PATH / --executable-path <path>   Custom browser binary
 *   PW_HEADLESS / --headless                         Run headless (default: false)
 *   PW_VIEWPORT / --viewport <WxH>                   Viewport size (default: 1440x900)
 */
import { chromium, type Browser, type BrowserContext, type Page, type Frame } from "playwright-core";
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "fs";
import { join, resolve } from "path";

const sessionId = process.argv[2];
const sessionDir = process.argv[3] || "test-reports";
if (!sessionId) { console.error("Usage: bun pw-server.ts <sessionId> [sessionDir] [flags...]"); process.exit(1); }

const SESSIONS_DIR = join(import.meta.dir, ".sessions");
mkdirSync(SESSIONS_DIR, { recursive: true });

// ── parse launch config from env + argv ─────────────────────────────────────
const extraArgs = process.argv.slice(4);
function getFlag(name: string): boolean { return extraArgs.includes(`--${name}`); }
function getArg(name: string): string | undefined {
  const idx = extraArgs.indexOf(`--${name}`);
  return idx !== -1 ? extraArgs[idx + 1] : undefined;
}

const executablePath = process.env.PW_EXECUTABLE_PATH || getArg("executable-path");
const headless = process.env.PW_HEADLESS === "1" || getFlag("headless");
const viewportStr = process.env.PW_VIEWPORT || getArg("viewport") || "1440x900";
const [vpW, vpH] = viewportStr.split("x").map(Number);

// Launch browser
const launchOpts: any = {
  headless,
  args: ["--no-sandbox", "--disable-setuid-sandbox", `--window-size=${vpW},${vpH}`],
};
if (executablePath) launchOpts.executablePath = executablePath;

const browser: Browser = await chromium.launch(launchOpts);
let ctx: BrowserContext = await browser.newContext({ viewport: { width: vpW, height: vpH } });
let page: Page = await ctx.newPage();

// ── dialog handling ─────────────────────────────────────────────────────────
let dialogBehavior: "accept" | "dismiss" | "ignore" = "accept";
let lastDialog: { type: string; message: string; defaultValue?: string } | null = null;

function setupPage(p: Page) {
  p.on("dialog", async (dialog) => {
    lastDialog = { type: dialog.type(), message: dialog.message(), defaultValue: dialog.defaultValue() };
    if (dialogBehavior === "accept") await dialog.accept();
    else if (dialogBehavior === "dismiss") await dialog.dismiss();
  });
}
setupPage(page);

// ── frame tracking ──────────────────────────────────────────────────────────
let activeFrame: Frame | null = null;
/** Returns the active frame or the page (both share interaction APIs) */
function getTarget(): Page | Frame { return activeFrame || page; }

// ── cross-frame measurement ─────────────────────────────────────────────────
/**
 * Compute an iframe's viewport-absolute offset by walking up the frame tree.
 * Each iframe's getBoundingClientRect() gives its position in the parent frame,
 * and we accumulate offsets until we reach the main frame.
 */
async function getFrameOffset(frame: Frame): Promise<{ x: number; y: number }> {
  let offsetX = 0, offsetY = 0;
  let current: Frame | null = frame;
  while (current && current !== page.mainFrame()) {
    const parent = current.parentFrame();
    if (!parent) break;
    // Find the iframe element in the parent frame that hosts `current`
    const frameElement = await current.frameElement();
    if (!frameElement) break;
    const box = await frameElement.boundingBox();
    if (!box) break;
    offsetX += box.x;
    offsetY += box.y;
    current = parent;
  }
  return { x: offsetX, y: offsetY };
}

/** Measure an element's viewport-absolute bounding box, handling iframes. */
async function measureElement(
  selector: string,
  searchFrame?: Frame | Page,
): Promise<{ x: number; y: number; w: number; h: number; cx: number; cy: number; frame: string } | null> {
  const target = searchFrame || getTarget();
  const el = await target.$(selector);
  if (el) {
    const box = await el.boundingBox();
    if (!box) return null;
    // If target is a frame (not the main page), add its offset
    let offsetX = 0, offsetY = 0;
    const frame = target === page ? page.mainFrame() : target as Frame;
    if (frame !== page.mainFrame()) {
      const off = await getFrameOffset(frame);
      offsetX = off.x;
      offsetY = off.y;
    }
    const x = Math.round(box.x + offsetX);
    const y = Math.round(box.y + offsetY);
    const w = Math.round(box.width);
    const h = Math.round(box.height);
    return { x, y, w, h, cx: Math.round(x + w / 2), cy: Math.round(y + h / 2), frame: frame.url() };
  }
  return null;
}

/**
 * Search for an element across all frames (main + all iframes recursively).
 * Returns the first match with viewport-absolute coordinates.
 */
async function measureAcrossFrames(selector: string): Promise<{ x: number; y: number; w: number; h: number; cx: number; cy: number; frame: string } | null> {
  // Try active frame / page first
  const result = await measureElement(selector);
  if (result) return result;
  // Search all frames
  for (const frame of page.frames()) {
    if (frame === page.mainFrame() && !activeFrame) continue; // already tried
    const r = await measureElement(selector, frame);
    if (r) return r;
  }
  return null;
}

/**
 * Collect all interactive elements across all frames with viewport-absolute coords.
 */
async function measureAllInteractive(scope?: string): Promise<any[]> {
  const allElements: any[] = [];
  const frames = page.frames();
  for (const frame of frames) {
    const offset = frame === page.mainFrame() ? { x: 0, y: 0 } : await getFrameOffset(frame);
    try {
      const elements = await frame.evaluate(INSPECT_JS, scope || "body");
      for (const el of elements) {
        if (!el.visible || !el.rect) continue;
        allElements.push({
          ...el,
          rect: {
            x: el.rect.x + offset.x,
            y: el.rect.y + offset.y,
            w: el.rect.w,
            h: el.rect.h,
          },
          cx: Math.round(el.rect.x + offset.x + el.rect.w / 2),
          cy: Math.round(el.rect.y + offset.y + el.rect.h / 2),
          frame: frame.url(),
        });
      }
    } catch { /* frame may have navigated or be cross-origin */ }
  }
  return allElements;
}

// ── inspect helper (shared by inspect + annotate) ───────────────────────────
const INSPECT_JS = (root: string) => {
  const sel = (el: Element): string => {
    const isDynamicId = (id: string) => /react-aria|:r\d+:|__\w+_\d+$|-\d+-\d+$/.test(id);
    const tag = el.tagName.toLowerCase();
    const cls = Array.from(el.classList).slice(0, 2).join(".");
    const name = el.getAttribute("name");
    const type = el.getAttribute("type");
    const role = el.getAttribute("role");
    const placeholder = el.getAttribute("placeholder");
    const ariaLabel = el.getAttribute("aria-label");
    const dataTestId = el.getAttribute("data-testid");
    if (name) return `${tag}[name="${name}"]`;
    if (dataTestId) return `[data-testid="${dataTestId}"]`;
    if (ariaLabel) return `${tag}[aria-label="${ariaLabel}"]`;
    if (placeholder) return `${tag}[placeholder="${placeholder}"]`;
    if (type && type !== "text") return `${tag}[type="${type}"]`;
    if (el.id && !isDynamicId(el.id)) return `#${el.id}`;
    if (role && cls) return `${tag}[role="${role}"].${cls}`;
    if (cls) return `${tag}.${cls}`;
    if (type) return `${tag}[type="${type}"]`;
    const parent = el.parentElement;
    if (parent) {
      const siblings = Array.from(parent.querySelectorAll(`:scope > ${tag}`));
      if (siblings.length > 1) return `${tag}:nth-of-type(${siblings.indexOf(el) + 1})`;
    }
    if (el.id) return `#${el.id}`;
    return tag;
  };
  const container = document.querySelector(root) || document.body;
  // Pass 1: standard interactive elements by selector
  const bySelector = container.querySelectorAll(
    'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick], [tabindex]'
  );
  // Pass 2: cursor:pointer elements (catches hover menus, clickable divs, etc.)
  const seen = new Set(Array.from(bySelector));
  const allVisible = container.querySelectorAll('*');
  const cursorPointer: Element[] = [];
  for (const el of Array.from(allVisible)) {
    if (seen.has(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) continue;
    if (getComputedStyle(el).cursor === 'pointer') {
      seen.add(el);
      cursorPointer.push(el);
    }
    if (seen.size >= 80) break;
  }
  const interactive = [...Array.from(bySelector), ...cursorPointer];
  return Array.from(interactive).slice(0, 50).map((el) => {
    const tag = el.tagName.toLowerCase();
    const rect = el.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
    return {
      selector: sel(el),
      tag,
      type: el.getAttribute("type") || undefined,
      text: (el.textContent || "").trim().slice(0, 60) || undefined,
      value: (el as HTMLInputElement).value || undefined,
      placeholder: el.getAttribute("placeholder") || undefined,
      enabled: !(el as HTMLInputElement).disabled,
      visible,
      rect: visible ? { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) } : undefined,
    };
  });
};

// ── command handler ─────────────────────────────────────────────────────────
async function handleCommand(cmd: string, args: string[]): Promise<string> {
  const t = getTarget(); // active frame or page

  switch (cmd) {
    // ── navigation (always on page, not frame) ─────────────────────────────
    case "navigate":
      await page.goto(args[0], { waitUntil: "domcontentloaded", timeout: 60_000 });
      activeFrame = null; // reset frame on navigation
      return `Navigated to ${args[0]}`;
    case "refresh":
      await page.reload({ waitUntil: "domcontentloaded", timeout: 30_000 });
      activeFrame = null;
      return "Refreshed.";
    case "back":
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 30_000 });
      activeFrame = null;
      return "Went back.";
    case "forward":
      await page.goForward({ waitUntil: "domcontentloaded", timeout: 30_000 });
      activeFrame = null;
      return "Went forward.";

    // ── interaction ─────────────────────────────────────────────────────────
    case "click":
      await t.click(args[0], { timeout: 10_000 });
      return `Clicked: ${args[0]}`;
    case "clickat": {
      const x = parseInt(args[0]);
      const y = parseInt(args[1]);
      await page.mouse.click(x, y);
      return `Clicked at (${x}, ${y}).`;
    }
    case "clickwatch": {
      const watchSel = args[0];
      const watchText = args[1];
      const watchScreenshot = resolve(args[2] || "clickwatch.png");
      const watchTimeout = parseInt(args[3] || "5000");
      await t.evaluate(({ searchText }) => {
        (window as any).__watchfor_found = false;
        if (document.body.innerText.includes(searchText)) {
          (window as any).__watchfor_found = true;
        } else {
          const observer = new MutationObserver(() => {
            if (document.body.innerText.includes(searchText)) {
              (window as any).__watchfor_found = true;
              observer.disconnect();
            }
          });
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        }
      }, { searchText: watchText });
      await t.click(watchSel, { timeout: 10_000 });
      try {
        await t.waitForFunction(() => (window as any).__watchfor_found === true, { timeout: watchTimeout });
      } catch {
        throw new Error(`Text "${watchText}" not found within ${watchTimeout}ms after clicking ${watchSel}`);
      }
      await page.screenshot({ path: watchScreenshot, fullPage: false });
      return `Captured "${watchText}" after click: ${watchScreenshot}`;
    }
    case "clicktext": {
      const text = args.join(" ");
      await t.getByText(text, { exact: false }).first().click({ timeout: 10_000 });
      return `Clicked text: ${text}`;
    }
    case "dblclick":
      await t.dblclick(args[0], { timeout: 10_000 });
      return `Double-clicked: ${args[0]}`;
    case "type": {
      const sel = args[0], text = args.slice(1).join(" ");
      await t.click(sel, { timeout: 10_000 });
      await t.fill(sel, "");
      await (t as Page).type?.(sel, text, { delay: 50 }) ?? await t.fill(sel, text);
      return `Typed into ${sel}: ${text}`;
    }
    case "fill": {
      const sel = args[0], text = args.slice(1).join(" ");
      await t.fill(sel, text, { timeout: 10_000 });
      return `Filled ${sel}: ${text}`;
    }
    case "reactfill": {
      const rSel = args[0], rVal = args.slice(1).join(" ");
      await t.evaluate(({ selector, value }) => {
        const el = document.querySelector(selector) as HTMLInputElement;
        if (!el) throw new Error(`Element not found: ${selector}`);
        const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        nativeSetter?.call(el, value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }, { selector: rSel, value: rVal });
      return `React-filled ${rSel}: ${rVal}`;
    }
    case "clear":
      await t.fill(args[0], "", { timeout: 10_000 });
      return `Cleared: ${args[0]}`;
    case "select":
      await t.selectOption(args[0], args[1], { timeout: 10_000 });
      return `Selected value '${args[1]}' in ${args[0]}`;
    case "selectlabel": {
      const sel = args[0], label = args.slice(1).join(" ");
      await t.selectOption(sel, { label }, { timeout: 10_000 });
      return `Selected label '${label}' in ${sel}`;
    }
    case "focus":
      await t.focus(args[0]);
      return `Focused: ${args[0]}`;
    case "blur":
      await t.evaluate(() => (document.activeElement as HTMLElement)?.blur());
      return "Blurred active element.";
    case "hover":
      await t.hover(args[0], { timeout: 10_000 });
      return `Hovered: ${args[0]}`;
    case "press":
      await page.keyboard.press(args[0]);
      return `Pressed: ${args[0]}`;
    case "tab":
      await page.keyboard.press("Tab");
      return "Pressed Tab.";
    case "scrolldown": {
      const px = parseInt(args[0] || "500");
      await t.evaluate((y) => window.scrollBy(0, y), px);
      return `Scrolled down ${px}px.`;
    }
    case "scrollup": {
      const px = parseInt(args[0] || "500");
      await t.evaluate((y) => window.scrollBy(0, -y), px);
      return `Scrolled up ${px}px.`;
    }
    case "scrollinside": {
      const scrollSel = args[0];
      const scrollPx = parseInt(args[1] || "300");
      await t.evaluate(({ selector, amount }) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error(`Element not found: ${selector}`);
        el.scrollTop += amount;
      }, { selector: scrollSel, amount: scrollPx });
      return `Scrolled inside ${scrollSel} by ${scrollPx}px.`;
    }

    // ── query ───────────────────────────────────────────────────────────────
    case "gettext":
      return (await t.textContent(args[0], { timeout: 10_000 })) ?? "";
    case "getvalue":
      return await t.inputValue(args[0], { timeout: 10_000 });
    case "getattr":
      return (await t.getAttribute(args[0], args[1], { timeout: 10_000 })) ?? "";
    case "isvisible":
      return String(await t.isVisible(args[0]));
    case "isenabled":
      return String(await t.isEnabled(args[0]));
    case "count":
      return String(await t.locator(args[0]).count());
    case "title":
      return await page.title();
    case "url":
      return page.url();

    // ── dom inspection ──────────────────────────────────────────────────────
    // ── locate (unified element discovery — replaces inspect/measure/measureall/annotate) ──
    case "locate":
    case "inspect":
    case "measure":
    case "measureall":
    case "annotate": {
      // Usage:
      //   locate                         — all interactive elements with coords (cross-frame)
      //   locate <selector>              — one element's coords (cross-frame)
      //   locate <selector> --screenshot [path]  — one element + crosshair screenshot
      //   locate --screenshot [path]     — all elements + annotated screenshot
      // Legacy aliases: inspect = locate, measure = locate <sel>, measureall = locate, annotate = locate --screenshot

      // Normalize legacy commands into locate args
      let locateArgs = [...args];
      if (cmd === "inspect") {
        // inspect [scope] → locate (scope is not a selector to measure, just filters the scan)
        // Keep as-is, handled below
      } else if (cmd === "measure") {
        // measure <selector> → locate <selector>
        // Already correct
      } else if (cmd === "measureall") {
        // measureall [scope] → locate
        // Already correct
      } else if (cmd === "annotate") {
        // annotate --target <sel> [path] → locate <sel> --screenshot [path]
        if (locateArgs[0] === "--target" || locateArgs[0] === "-t") {
          const sel = locateArgs[1];
          const path = locateArgs[2];
          locateArgs = [sel, "--screenshot", ...(path ? [path] : [])];
        } else {
          // annotate [scope] [path] → locate --screenshot [path]
          const scope = locateArgs[0] && !locateArgs[0].endsWith(".png") ? locateArgs[0] : undefined;
          const path = locateArgs[locateArgs[0]?.endsWith(".png") ? 0 : 1];
          locateArgs = ["--screenshot", ...(path ? [path] : [])];
          if (scope) locateArgs = ["--scope", scope, ...locateArgs];
        }
      }

      const hasScreenshot = locateArgs.includes("--screenshot");
      const ssIdx = locateArgs.indexOf("--screenshot");
      const ssPath = hasScreenshot ? resolve(locateArgs[ssIdx + 1] && !locateArgs[ssIdx + 1].startsWith("--") ? locateArgs[ssIdx + 1] : "locate.png") : undefined;
      const scopeIdx = locateArgs.indexOf("--scope");
      const scope = scopeIdx !== -1 ? locateArgs[scopeIdx + 1] : undefined;
      // Determine if we're locating a single element or all
      const selector = locateArgs[0] && !locateArgs[0].startsWith("--") ? locateArgs[0] : undefined;

      if (selector) {
        // ── Single element ──
        const m = await measureAcrossFrames(selector);
        if (!m) throw new Error(`Element not found in any frame: ${selector}`);

        if (hasScreenshot && ssPath) {
          const screenshotBuf = await page.screenshot({ fullPage: false });
          const base64Img = screenshotBuf.toString("base64");
          const vp = page.viewportSize() || { width: vpW, height: vpH };
          const overlay = `
            <div style="position:absolute;left:${m.x}px;top:${m.y}px;width:${m.w}px;height:${m.h}px;
                        border:3px solid #00e0ff;box-sizing:border-box;pointer-events:none;
                        box-shadow:0 0 0 1px rgba(0,0,0,0.5),inset 0 0 0 1px rgba(0,0,0,0.3);"></div>
            <div style="position:absolute;left:${m.cx}px;top:0;width:1px;height:${vp.height}px;
                        background:rgba(0,224,255,0.5);pointer-events:none;"></div>
            <div style="position:absolute;top:${m.cy}px;left:0;width:${vp.width}px;height:1px;
                        background:rgba(0,224,255,0.5);pointer-events:none;"></div>
            <div style="position:absolute;left:${m.cx + 4}px;top:${m.cy + 4}px;
                        background:rgba(0,0,0,0.8);color:#00e0ff;font:bold 13px monospace;
                        padding:3px 7px;border-radius:4px;white-space:nowrap;pointer-events:none;">
              (${m.cx}, ${m.cy}) ${m.w}x${m.h}
            </div>`;
          const html = `<!DOCTYPE html><html><head><style>*{margin:0;padding:0;}</style></head>
            <body style="width:${vp.width}px;height:${vp.height}px;position:relative;">
              <img src="data:image/png;base64,${base64Img}" style="width:100%;height:100%;display:block;"/>
              ${overlay}
            </body></html>`;
          const ap = await ctx.newPage();
          await ap.setViewportSize(vp);
          await ap.setContent(html, { waitUntil: "load" });
          await ap.screenshot({ path: ssPath, fullPage: false });
          await ap.close();
          return JSON.stringify({ screenshot: ssPath, ...m }, null, 2);
        }
        return JSON.stringify(m, null, 2);
      }

      // ── All elements ──
      const allEls = await measureAllInteractive(scope);

      if (hasScreenshot && ssPath) {
        const screenshotBuf = await page.screenshot({ fullPage: false });
        const base64Img = screenshotBuf.toString("base64");
        const vp = page.viewportSize() || { width: vpW, height: vpH };
        const visibleEls = allEls.filter((e: any) => e.visible && e.rect);
        const badges = visibleEls.map((el: any, i: number) => `
          <div style="position:absolute; left:${el.rect.x}px; top:${el.rect.y}px;
                      width:${el.rect.w}px; height:${el.rect.h}px;
                      border: 2px solid rgba(255,50,50,0.5); pointer-events:none; box-sizing:border-box;">
            <span style="position:absolute; top:-12px; left:-12px;
                         background:#e53e3e; color:white; font:bold 11px sans-serif;
                         min-width:20px; height:20px; border-radius:50%;
                         display:flex; align-items:center; justify-content:center;
                         padding:0 4px; box-shadow:0 1px 3px rgba(0,0,0,0.4);">${i + 1}</span>
          </div>
        `).join("");
        const html = `<!DOCTYPE html><html><head><style>*{margin:0;padding:0;}</style></head>
          <body style="width:${vp.width}px;height:${vp.height}px;position:relative;">
            <img src="data:image/png;base64,${base64Img}" style="width:100%;height:100%;display:block;"/>
            ${badges}
          </body></html>`;
        const ap = await ctx.newPage();
        await ap.setViewportSize(vp);
        await ap.setContent(html, { waitUntil: "load" });
        await ap.screenshot({ path: ssPath, fullPage: false });
        await ap.close();
        const legend = visibleEls.map((el: any, i: number) => ({
          n: i + 1, selector: el.selector, tag: el.tag, text: el.text, type: el.type,
          cx: el.cx, cy: el.cy,
          frame: el.frame !== page.url() ? el.frame : undefined,
        }));
        return JSON.stringify({ screenshot: ssPath, legend }, null, 2);
      }
      return JSON.stringify(allEls, null, 2);
    }

    case "html": {
      const html = await t.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return `No element found: ${sel}`;
        const clone = el.cloneNode(true) as Element;
        clone.querySelectorAll("*").forEach((child, i) => { if (i > 20) child.remove(); });
        return clone.outerHTML;
      }, args[0]);
      return html;
    }

    case "activeelement":
      return await t.evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body) return "No focused element (body)";
        return JSON.stringify({ tag: el.tagName.toLowerCase(), id: el.id || undefined, name: el.getAttribute("name") || undefined, type: el.getAttribute("type") || undefined, class: el.className || undefined, value: (el as HTMLInputElement).value || undefined, text: (el.textContent || "").trim().slice(0, 60) || undefined }, null, 2);
      });

    case "find": {
      const searchText = args.join(" ");
      const matches = await t.evaluate((text) => {
        const lower = text.toLowerCase();
        const all = document.querySelectorAll("*");
        const results: { selector: string; tag: string; text: string; visible: boolean }[] = [];
        for (const el of Array.from(all)) {
          const directText = Array.from(el.childNodes).filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent?.trim()).join(" ");
          const fullText = (el.textContent || "").trim();
          if (directText.toLowerCase().includes(lower) || (fullText.length < 100 && fullText.toLowerCase().includes(lower))) {
            const tag = el.tagName.toLowerCase();
            if (["script", "style", "html", "head", "body"].includes(tag)) continue;
            const id = el.id ? `#${el.id}` : "";
            const cls = el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "";
            const name = el.getAttribute("name") ? `[name="${el.getAttribute("name")}"]` : "";
            const rect = el.getBoundingClientRect();
            results.push({ selector: id || `${tag}${name || cls}`, tag, text: fullText.slice(0, 80), visible: rect.width > 0 && rect.height > 0 });
            if (results.length >= 15) break;
          }
        }
        return results;
      }, searchText);
      return JSON.stringify(matches, null, 2);
    }

    case "formstate": {
      const scope = args[0] || "body";
      const fields = await t.evaluate((root) => {
        const container = document.querySelector(root) || document.body;
        const inputs = container.querySelectorAll("input, select, textarea");
        return Array.from(inputs).map((el) => {
          const input = el as HTMLInputElement;
          const tag = el.tagName.toLowerCase();
          return {
            selector: el.id ? `#${el.id}` : (el.getAttribute("name") ? `${tag}[name="${el.getAttribute("name")}"]` : `${tag}.${el.className?.split(" ")[0] || "unknown"}`),
            tag, type: el.getAttribute("type") || undefined, name: el.getAttribute("name") || undefined,
            label: el.id ? (document.querySelector(`label[for="${el.id}"]`)?.textContent?.trim() || undefined) : undefined,
            value: input.value || "", checked: input.type === "checkbox" || input.type === "radio" ? input.checked : undefined,
            placeholder: el.getAttribute("placeholder") || undefined, required: input.required || undefined,
            disabled: input.disabled || undefined, validationMessage: input.validationMessage || undefined, valid: input.validity?.valid,
          };
        });
      }, scope);
      return JSON.stringify(fields, null, 2);
    }

    // ── evaluation ──────────────────────────────────────────────────────────
    case "evaluate": {
      // Support -b <base64> flag
      let code: string;
      if (args[0] === "-b" || args[0] === "--base64") {
        code = Buffer.from(args[1], "base64").toString("utf-8");
      } else {
        code = args.join(" ");
      }
      const result = await t.evaluate(code);
      return typeof result === "string" ? result : JSON.stringify(result, null, 2);
    }
    case "waitfor":
      await t.waitForSelector(args[0], { timeout: parseInt(args[1] || "10000") });
      return `Found: ${args[0]}`;
    case "watchfor": {
      const wfText = args[0];
      const wfScreenshot = resolve(args[1] || "watchfor.png");
      const wfTimeout = parseInt(args[2] || "5000");
      await t.evaluate(({ searchText }) => {
        (window as any).__watchfor_found = false;
        if (document.body.innerText.includes(searchText)) {
          (window as any).__watchfor_found = true;
        } else {
          const observer = new MutationObserver(() => {
            if (document.body.innerText.includes(searchText)) {
              (window as any).__watchfor_found = true;
              observer.disconnect();
            }
          });
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        }
      }, { searchText: wfText });
      try {
        await t.waitForFunction(() => (window as any).__watchfor_found === true, { timeout: wfTimeout });
      } catch {
        throw new Error(`Text "${wfText}" not found within ${wfTimeout}ms`);
      }
      await page.screenshot({ path: wfScreenshot, fullPage: false });
      return `Captured "${wfText}": ${wfScreenshot}`;
    }
    case "wait":
      await new Promise(r => setTimeout(r, parseInt(args[0] || "1000")));
      return `Waited ${args[0] || 1000}ms.`;

    // ── capture ─────────────────────────────────────────────────────────────
    case "screenshot": {
      const ssPath = resolve(args[0] || "screenshot.png");
      const rawBuf = await page.screenshot({ fullPage: false });
      const vp = page.viewportSize() || { width: vpW, height: vpH };
      // Ruler bars on all 4 edges with labels every 50px, ticks every 25px
      const R = 20; // ruler bar thickness in px
      const W = vp.width, H = vp.height;
      const totalW = R + W + R, totalH = R + H + R;
      const gridParts: string[] = [];
      // ── subtle page grid lines (25px cells) ──
      for (let x = 25; x < W; x += 25) {
        const major = x % 100 === 0;
        gridParts.push(`<div style="position:absolute;left:${R + x}px;top:${R}px;width:1px;height:${H}px;background:rgba(255,0,0,${major ? 0.3 : 0.1});"></div>`);
      }
      for (let y = 25; y < H; y += 25) {
        const major = y % 100 === 0;
        gridParts.push(`<div style="position:absolute;top:${R + y}px;left:${R}px;height:1px;width:${W}px;background:rgba(255,0,0,${major ? 0.3 : 0.1});"></div>`);
      }
      // ── helper: generate ticks + labels for a ruler ──
      function hRuler(top: number, tickDir: "down" | "up") {
        const parts: string[] = [];
        parts.push(`<div style="position:absolute;top:${top}px;left:0;width:${totalW}px;height:${R}px;background:#222;"></div>`);
        for (let x = 0; x <= W; x += 25) {
          const isMajor = x % 100 === 0, isMid = x % 50 === 0 && !isMajor;
          const tickH = isMajor ? R : isMid ? 12 : 6;
          const tickTop = tickDir === "down" ? top : top + R - tickH;
          parts.push(`<div style="position:absolute;left:${R + x}px;top:${tickTop}px;width:1px;height:${tickH}px;background:${isMajor ? '#ff4444' : '#888'};"></div>`);
          if (isMajor || isMid) {
            const labelTop = tickDir === "down" ? top + 1 : top + R - 11;
            parts.push(`<div style="position:absolute;left:${R + x + 2}px;top:${labelTop}px;color:${isMajor ? '#ff6666' : '#aaa'};font:${isMajor ? 'bold' : 'normal'} 9px monospace;white-space:nowrap;">${x}</div>`);
          }
        }
        return parts;
      }
      function vRuler(left: number, tickDir: "right" | "left") {
        const parts: string[] = [];
        parts.push(`<div style="position:absolute;top:0;left:${left}px;width:${R}px;height:${totalH}px;background:#222;"></div>`);
        for (let y = 0; y <= H; y += 25) {
          const isMajor = y % 100 === 0, isMid = y % 50 === 0 && !isMajor;
          const tickW = isMajor ? R : isMid ? 12 : 6;
          const tickLeft = tickDir === "right" ? left : left + R - tickW;
          parts.push(`<div style="position:absolute;top:${R + y}px;left:${tickLeft}px;width:${tickW}px;height:1px;background:${isMajor ? '#ff4444' : '#888'};"></div>`);
          if (isMajor || isMid) {
            const labelLeft = tickDir === "right" ? left + 1 : left + R - 18;
            parts.push(`<div style="position:absolute;top:${R + y + 1}px;left:${labelLeft}px;color:${isMajor ? '#ff6666' : '#aaa'};font:${isMajor ? 'bold' : 'normal'} 9px monospace;white-space:nowrap;">${y}</div>`);
          }
        }
        return parts;
      }
      gridParts.push(...hRuler(0, "down"));          // top
      gridParts.push(...hRuler(R + H, "up"));         // bottom
      gridParts.push(...vRuler(0, "right"));           // left
      gridParts.push(...vRuler(R + W, "left"));        // right
      // ── corner squares ──
      for (const [cx, cy] of [[0, 0], [R + W, 0], [0, R + H], [R + W, R + H]])
        gridParts.push(`<div style="position:absolute;top:${cy}px;left:${cx}px;width:${R}px;height:${R}px;background:#333;"></div>`);
      // ── auto-annotate primary elements with (cx,cy) labels ──
      const PRIMARY_TAGS = new Set(["button", "input", "select", "textarea"]);
      const PRIMARY_ROLES = new Set(["button", "tab", "menuitem", "link"]);
      const MIN_AREA = 400; // minimum area to qualify as primary
      const allInteractive = await measureAllInteractive();
      const primaryEls = allInteractive.filter((el: any) => {
        if (!el.rect || !el.visible) return false;
        const area = el.rect.w * el.rect.h;
        if (area < 100) return false;
        if (PRIMARY_TAGS.has(el.tag)) return true;
        if (el.selector && PRIMARY_ROLES.has(el.selector.match(/role="(\w+)"/)?.[1] || "")) return true;
        // cursor:pointer divs, spans, etc. (hover menus, clickable elements) — include if visible and large enough
        if (el.tag === "a" && area >= MIN_AREA) return true;
        if (el.tag === "div" || el.tag === "span" || el.tag === "li") {
          if (area >= MIN_AREA) return true;
        }
        return false;
      }).slice(0, 25); // cap at 25
      const labels: any[] = [];
      // Track occupied label positions to avoid overlaps
      const usedLabelSlots: { x: number; y: number; w: number; h: number }[] = [];
      function findLabelPos(prefX: number, prefY: number, labelW: number, labelH: number): { x: number; y: number } {
        let x = prefX, y = prefY;
        // Nudge down until no overlap with existing labels
        for (let attempt = 0; attempt < 10; attempt++) {
          const overlaps = usedLabelSlots.some(s =>
            x < s.x + s.w && x + labelW > s.x && y < s.y + s.h && y + labelH > s.y
          );
          if (!overlaps) break;
          y += labelH + 2;
        }
        usedLabelSlots.push({ x, y, w: labelW, h: labelH });
        return { x, y };
      }
      primaryEls.forEach((el: any) => {
        const lx = el.rect.x, ly = el.rect.y;
        const labelW = 75, labelH = 14;
        const prefX = R + Math.min(lx + el.rect.w + 2, W - labelW - 5);
        const prefY = ly < 20 ? R + ly + el.rect.h + 2 : R + ly - labelH - 2;
        const pos = findLabelPos(prefX, prefY, labelW, labelH);
        gridParts.push(`<div style="position:absolute;left:${R + lx}px;top:${R + ly}px;width:${el.rect.w}px;height:${el.rect.h}px;border:2px solid rgba(0,200,255,0.6);box-sizing:border-box;pointer-events:none;border-radius:3px;"></div>`);
        gridParts.push(`<div style="position:absolute;left:${pos.x}px;top:${pos.y}px;background:rgba(0,0,0,0.8);color:#0ff;font:bold 10px monospace;padding:1px 4px;border-radius:3px;white-space:nowrap;pointer-events:none;z-index:1;">(${el.cx},${el.cy})</div>`);
        labels.push({ selector: el.selector, tag: el.tag, text: el.text, type: el.type, cx: el.cx, cy: el.cy });
      });
      const gridHtml = `<!DOCTYPE html><html><head><style>*{margin:0;padding:0;}</style></head>
        <body style="width:${totalW}px;height:${totalH}px;position:relative;overflow:hidden;">
          <img src="data:image/png;base64,${rawBuf.toString("base64")}" style="position:absolute;left:${R}px;top:${R}px;width:${W}px;height:${H}px;display:block;"/>
          ${gridParts.join("\n")}
        </body></html>`;
      const gridPage = await ctx.newPage();
      await gridPage.setViewportSize({ width: totalW, height: totalH });
      await gridPage.setContent(gridHtml, { waitUntil: "load" });
      await gridPage.screenshot({ path: ssPath, fullPage: false });
      await gridPage.close();
      if (labels.length > 0) {
        return JSON.stringify({ screenshot: ssPath, primary: labels }, null, 2);
      }
      return `Screenshot: ${ssPath}`;
    }
    case "fullscreenshot": {
      const path = resolve(args[0] || "screenshot-full.png");
      await page.screenshot({ path, fullPage: true });
      return `Full screenshot: ${path}`;
    }
    case "burst": {
      const count = parseInt(args[0] || "5");
      const delayMs = parseInt(args[1] || "300");
      const prefix = args[2] || "burst";
      const paths: string[] = [];
      for (let i = 1; i <= count; i++) {
        const path = resolve(`${prefix}-${i}.png`);
        await page.screenshot({ path, fullPage: false });
        paths.push(path);
        if (i < count) await new Promise(r => setTimeout(r, delayMs));
      }
      return JSON.stringify(paths);
    }

    // annotate is handled by the unified locate block above

    // ── diff screenshots ────────────────────────────────────────────────────
    case "diff": {
      const path1 = resolve(args[0]);
      const path2 = resolve(args[1]);
      const outputPath = resolve(args[2] || "diff.png");
      if (!existsSync(path1)) throw new Error(`File not found: ${path1}`);
      if (!existsSync(path2)) throw new Error(`File not found: ${path2}`);
      const b1 = readFileSync(path1).toString("base64");
      const b2 = readFileSync(path2).toString("base64");
      const vp = page.viewportSize() || { width: vpW, height: vpH };
      const diffHtml = `<!DOCTYPE html><html><head><style>*{margin:0;padding:0;}canvas{display:block;}</style></head>
        <body><canvas id="c"></canvas>
        <script>
          const c = document.getElementById('c');
          const ctx = c.getContext('2d');
          const img1 = new Image(); const img2 = new Image();
          let loaded = 0;
          function onLoad() {
            if (++loaded < 2) return;
            const w = Math.max(img1.width, img2.width);
            const h = Math.max(img1.height, img2.height);
            c.width = w; c.height = h;
            ctx.drawImage(img1, 0, 0);
            const d1 = ctx.getImageData(0, 0, w, h);
            ctx.drawImage(img2, 0, 0);
            const d2 = ctx.getImageData(0, 0, w, h);
            const out = ctx.createImageData(w, h);
            let diffPx = 0;
            for (let i = 0; i < d1.data.length; i += 4) {
              const dr = Math.abs(d1.data[i] - d2.data[i]);
              const dg = Math.abs(d1.data[i+1] - d2.data[i+1]);
              const db = Math.abs(d1.data[i+2] - d2.data[i+2]);
              if (dr + dg + db > 30) {
                out.data[i] = 255; out.data[i+1] = 50; out.data[i+2] = 50; out.data[i+3] = 255;
                diffPx++;
              } else {
                out.data[i] = d2.data[i]; out.data[i+1] = d2.data[i+1]; out.data[i+2] = d2.data[i+2];
                out.data[i+3] = 128;
              }
            }
            ctx.putImageData(out, 0, 0);
            const total = w * h;
            document.title = JSON.stringify({ diffPixels: diffPx, totalPixels: total, similarity: ((1 - diffPx/total) * 100).toFixed(2) + '%' });
          }
          img1.onload = onLoad; img2.onload = onLoad;
          img1.src = 'data:image/png;base64,${b1}';
          img2.src = 'data:image/png;base64,${b2}';
        </script></body></html>`;
      const diffPage = await ctx.newPage();
      await diffPage.setViewportSize(vp);
      await diffPage.setContent(diffHtml, { waitUntil: "load" });
      await diffPage.waitForFunction(() => document.title.startsWith("{"), { timeout: 5000 });
      const stats = JSON.parse(await diffPage.title());
      await diffPage.screenshot({ path: outputPath, fullPage: false });
      await diffPage.close();
      return JSON.stringify({ diffImage: outputPath, ...stats }, null, 2);
    }

    // ── tab management ──────────────────────────────────────────────────────
    case "tabs": {
      const pages = ctx.pages();
      return JSON.stringify(pages.map((p, i) => ({
        index: i, url: p.url(), active: p === page,
      })), null, 2);
    }
    case "newtab": {
      const newPage = await ctx.newPage();
      setupPage(newPage);
      page = newPage;
      activeFrame = null;
      if (args[0]) await page.goto(args[0], { waitUntil: "domcontentloaded", timeout: 60_000 });
      return `New tab opened (index ${ctx.pages().indexOf(page)}).`;
    }
    case "switchtab": {
      const pages = ctx.pages();
      const idx = parseInt(args[0]);
      if (idx < 0 || idx >= pages.length) throw new Error(`Tab index ${idx} out of range (0-${pages.length - 1})`);
      page = pages[idx];
      activeFrame = null;
      return `Switched to tab ${idx}: ${page.url()}`;
    }
    case "closetab": {
      const pages = ctx.pages();
      const idx = args[0] !== undefined ? parseInt(args[0]) : pages.indexOf(page);
      if (idx < 0 || idx >= pages.length) throw new Error(`Tab index ${idx} out of range`);
      const closing = pages[idx];
      await closing.close();
      const remaining = ctx.pages();
      if (remaining.length === 0) {
        page = await ctx.newPage();
        setupPage(page);
      } else if (closing === page) {
        page = remaining[Math.min(idx, remaining.length - 1)];
      }
      activeFrame = null;
      return `Closed tab ${idx}. Active: ${page.url()}`;
    }

    // ── frame management ────────────────────────────────────────────────────
    case "frame": {
      const frameEl = await page.$(args[0]);
      if (!frameEl) throw new Error(`Frame element not found: ${args[0]}`);
      const frame = await frameEl.contentFrame();
      if (!frame) throw new Error(`Not an iframe: ${args[0]}`);
      activeFrame = frame;
      return `Switched to frame: ${args[0]}`;
    }
    case "mainframe":
      activeFrame = null;
      return "Switched to main frame.";

    // ── state management ────────────────────────────────────────────────────
    case "statesave": {
      const statePath = resolve(args[0]);
      const cookies = await ctx.cookies();
      const localStorage = await t.evaluate(() => JSON.stringify(window.localStorage));
      const state = { cookies, localStorage: JSON.parse(localStorage), url: page.url() };
      writeFileSync(statePath, JSON.stringify(state, null, 2));
      return `State saved: ${statePath}`;
    }
    case "stateload": {
      const statePath = resolve(args[0]);
      if (!existsSync(statePath)) throw new Error(`State file not found: ${statePath}`);
      const state = JSON.parse(readFileSync(statePath, "utf-8"));
      if (state.cookies?.length) await ctx.addCookies(state.cookies);
      if (state.url) await page.goto(state.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      if (state.localStorage) {
        await page.evaluate((ls) => {
          for (const [k, v] of Object.entries(ls)) window.localStorage.setItem(k, v as string);
        }, state.localStorage);
      }
      activeFrame = null;
      return `State loaded from: ${statePath}`;
    }

    // ── cookies ─────────────────────────────────────────────────────────────
    case "cookies":
      if (args[0] === "clear") { await ctx.clearCookies(); return "Cookies cleared."; }
      if (args[0] === "set") {
        const cookie = JSON.parse(args.slice(1).join(" "));
        await ctx.addCookies([cookie]);
        return `Cookie set: ${cookie.name}`;
      }
      return JSON.stringify(await ctx.cookies(), null, 2);

    // ── localStorage ────────────────────────────────────────────────────────
    case "localstorage":
      if (args[0] === "clear") {
        await t.evaluate(() => window.localStorage.clear());
        return "localStorage cleared.";
      }
      if (args[0] === "set") {
        await t.evaluate(({ k, v }) => window.localStorage.setItem(k, v), { k: args[1], v: args.slice(2).join(" ") });
        return `localStorage set: ${args[1]}`;
      }
      if (args[0] === "get") {
        return (await t.evaluate((k) => window.localStorage.getItem(k), args[1])) ?? "(null)";
      }
      return await t.evaluate(() => JSON.stringify(window.localStorage));

    // ── dialog ──────────────────────────────────────────────────────────────
    case "dialog":
      if (args[0] === "accept" || args[0] === "dismiss" || args[0] === "ignore") {
        dialogBehavior = args[0];
        return `Dialog behavior set to: ${args[0]}`;
      }
      return JSON.stringify(lastDialog || { message: "No dialog recorded" }, null, 2);

    // ── viewport ────────────────────────────────────────────────────────────
    case "viewport": {
      const w = parseInt(args[0]);
      const h = parseInt(args[1]);
      await page.setViewportSize({ width: w, height: h });
      return `Viewport set to ${w}x${h}.`;
    }

    // measure/measureall are handled by the unified locate block above

    // ── mouse (coordinates-first API) ──────────────────────────────────────
    case "mouse": {
      const sub = args[0];
      switch (sub) {
        case "click": {
          const mx = parseFloat(args[1]);
          const my = parseFloat(args[2]);
          const button = (args[3] as "left" | "right" | "middle") || "left";
          await page.mouse.click(mx, my, { button });
          return `Mouse click at (${mx}, ${my}) [${button}]`;
        }
        case "dblclick": {
          const mx = parseFloat(args[1]);
          const my = parseFloat(args[2]);
          await page.mouse.dblclick(mx, my);
          return `Mouse dblclick at (${mx}, ${my})`;
        }
        case "move": {
          const mx = parseFloat(args[1]);
          const my = parseFloat(args[2]);
          await page.mouse.move(mx, my);
          return `Mouse moved to (${mx}, ${my})`;
        }
        case "down": {
          const button = (args[1] as "left" | "right" | "middle") || "left";
          await page.mouse.down({ button });
          return `Mouse down [${button}]`;
        }
        case "up": {
          const button = (args[1] as "left" | "right" | "middle") || "left";
          await page.mouse.up({ button });
          return `Mouse up [${button}]`;
        }
        case "wheel": {
          const dy = parseFloat(args[1] || "100");
          const dx = parseFloat(args[2] || "0");
          await page.mouse.wheel(dx, dy);
          return `Mouse wheel dx=${dx} dy=${dy}`;
        }
        default:
          throw new Error(`Unknown mouse command: ${sub}. Use: click, dblclick, move, down, up, wheel`);
      }
    }

    // ── hovershot (hover → wait → screenshot — for cascading menus) ────────
    case "hovershot": {
      // Usage: hovershot <x> <y> [screenshot-path] [wait-ms]
      const hx = parseFloat(args[0]);
      const hy = parseFloat(args[1]);
      const hsPath = resolve(args[2] || "hovershot.png");
      const hsWait = parseInt(args[3] || "500");
      await page.mouse.move(hx, hy);
      await new Promise(r => setTimeout(r, hsWait));
      const hsResult = await handleCommand("screenshot", [hsPath]);
      return hsResult;
    }

    // ── hovermenu (navigate entire cascading menu chain in one call) ────────
    case "hovermenu": {
      // Usage: hovermenu <x1,y1> <x2,y2> ... <xN,yN> [--click] [--screenshot-dir <dir>] [--wait <ms>]
      // Moves mouse through each waypoint, waiting at each for submenus to appear.
      // Takes an auto-annotated screenshot at each level.
      // If --click is present, clicks the final waypoint instead of just hovering.
      // Returns screenshots + primary elements discovered at each level.
      const doClick = args.includes("--click");
      const waitIdx = args.indexOf("--wait");
      const hoverWait = waitIdx !== -1 ? parseInt(args[waitIdx + 1]) : 500;
      const dirIdx = args.indexOf("--screenshot-dir");
      const ssDir = dirIdx !== -1 ? resolve(args[dirIdx + 1]) : resolve("hovermenu");
      // Parse waypoints (x,y pairs)
      const waypoints: { x: number; y: number }[] = [];
      for (const a of args) {
        if (a.startsWith("--")) break;
        const m = a.match(/^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/);
        if (m) waypoints.push({ x: parseFloat(m[1]), y: parseFloat(m[2]) });
      }
      if (waypoints.length < 1) throw new Error("Usage: hovermenu <x1,y1> <x2,y2> ... [--click] [--wait <ms>] [--screenshot-dir <dir>]");
      mkdirSync(ssDir, { recursive: true });
      const levels: any[] = [];
      for (let i = 0; i < waypoints.length; i++) {
        const wp = waypoints[i];
        const isLast = i === waypoints.length - 1;
        // Move to waypoint — use intermediate steps to stay within menu zones
        if (i > 0) {
          const prev = waypoints[i - 1];
          // Move in L-shape: horizontal first, then vertical — avoids crossing menu gaps diagonally
          if (Math.abs(wp.x - prev.x) > 10) {
            await page.mouse.move(wp.x, prev.y, { steps: 5 });
            await new Promise(r => setTimeout(r, 50));
          }
          await page.mouse.move(wp.x, wp.y, { steps: 5 });
        } else {
          await page.mouse.move(wp.x, wp.y, { steps: 5 });
        }
        // Click on final waypoint if requested
        if (isLast && doClick) {
          await new Promise(r => setTimeout(r, 100));
          await page.mouse.click(wp.x, wp.y);
          await new Promise(r => setTimeout(r, hoverWait));
        } else {
          await new Promise(r => setTimeout(r, hoverWait));
        }
        // Screenshot at this level
        const levelPath = join(ssDir, `level-${i + 1}.png`);
        const ssResult = await handleCommand("screenshot", [levelPath]);
        let primary: any[] = [];
        try { primary = JSON.parse(ssResult).primary || []; } catch {}
        levels.push({
          level: i + 1,
          waypoint: wp,
          action: isLast && doClick ? "click" : "hover",
          screenshot: levelPath,
          primary,
        });
      }
      return JSON.stringify({ levels }, null, 2);
    }

    // ── keyboard (standalone keyboard API) ─────────────────────────────────
    case "keyboard": {
      const sub = args[0];
      switch (sub) {
        case "type": {
          const text = args.slice(1).join(" ");
          await page.keyboard.type(text, { delay: 50 });
          return `Typed: ${text}`;
        }
        case "press": {
          await page.keyboard.press(args[1]);
          return `Pressed: ${args[1]}`;
        }
        case "down": {
          await page.keyboard.down(args[1]);
          return `Key down: ${args[1]}`;
        }
        case "up": {
          await page.keyboard.up(args[1]);
          return `Key up: ${args[1]}`;
        }
        case "inserttext": {
          const text = args.slice(1).join(" ");
          await page.keyboard.insertText(text);
          return `Inserted text: ${text}`;
        }
        default:
          throw new Error(`Unknown keyboard command: ${sub}. Use: type, press, down, up, inserttext`);
      }
    }

    // ── close ───────────────────────────────────────────────────────────────
    case "close":
      await browser.close();
      try { const { unlinkSync } = await import("fs"); unlinkSync(join(SESSIONS_DIR, `${sessionId}.json`)); } catch {}
      setTimeout(() => process.exit(0), 100);
      return `Session ${sessionId} closed.`;

    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

// ── batch execution ─────────────────────────────────────────────────────────
interface BatchStepResult {
  step: number;
  cmd: string;
  args: string[];
  success: boolean;
  result: string;
  screenshot: string;
  error?: string;
}

interface BatchResult {
  steps: BatchStepResult[];
  tiledScreenshot: string;
  stoppedAtStep?: number;
}

const PROHIBITED_IN_BATCH = new Set(["screenshot", "fullscreenshot", "burst", "close", "launch"]);

async function handleBatch(
  commands: { cmd: string; args: string[] }[],
  args: string[],
): Promise<BatchResult> {
  if (!commands.length) throw new Error("No commands provided for batch");

  for (const c of commands) {
    if (PROHIBITED_IN_BATCH.has(c.cmd)) {
      throw new Error(`Command '${c.cmd}' cannot be used inside batch`);
    }
  }

  const prefix = resolve(args[0] || "batch");
  const steps: BatchStepResult[] = [];

  for (let i = 0; i < commands.length; i++) {
    const { cmd, args: cmdArgs } = commands[i];
    const screenshotPath = `${prefix}-${i + 1}.png`;

    let result = "";
    let success = true;
    let error: string | undefined;

    try {
      result = await handleCommand(cmd, cmdArgs);
    } catch (err: any) {
      success = false;
      error = err.message;
    }

    try {
      await page.screenshot({ path: screenshotPath, fullPage: false });
    } catch (screenshotErr: any) {
      error = (error || "") + ` Screenshot failed: ${screenshotErr.message}`;
    }

    steps.push({ step: i + 1, cmd, args: cmdArgs, success, result, screenshot: screenshotPath, error });
    if (!success) break;
  }

  const tiledPath = `${prefix}-tiled.png`;
  let tiledScreenshot = "";
  try {
    await generateTiledScreenshot(steps.map(s => s.screenshot), tiledPath);
    tiledScreenshot = tiledPath;
  } catch {}

  return {
    steps,
    tiledScreenshot,
    stoppedAtStep: steps.find(s => !s.success)?.step,
  };
}

async function generateTiledScreenshot(imagePaths: string[], outputPath: string): Promise<void> {
  const images = imagePaths
    .filter(p => existsSync(p))
    .map((p, i) => ({
      index: i + 1,
      base64: readFileSync(p).toString("base64"),
    }));

  const count = images.length;
  if (count === 0) throw new Error("No images to tile");

  let cols: number, rows: number;
  if (count <= 2) { cols = count; rows = 1; }
  else if (count === 3) { cols = 3; rows = 1; }
  else if (count === 4) { cols = 2; rows = 2; }
  else { cols = 3; rows = Math.ceil(count / 3); }

  const tileW = 480, tileH = 300;
  const totalW = cols * tileW;
  const totalH = rows * tileH;

  const html = `<!DOCTYPE html>
<html><head><style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  body { width: ${totalW}px; height: ${totalH}px; background: #1a1a1a; }
  .grid { display: grid; grid-template-columns: repeat(${cols}, ${tileW}px); }
  .tile { width: ${tileW}px; height: ${tileH}px; position: relative; overflow: hidden; }
  .tile img { width: 100%; height: 100%; object-fit: cover; }
  .label {
    position: absolute; top: 6px; left: 6px;
    background: rgba(0,0,0,0.75); color: #fff;
    font: bold 18px sans-serif; padding: 2px 10px;
    border-radius: 4px;
  }
  .tile.fail { outline: 3px solid #ff4444; outline-offset: -3px; }
</style></head><body>
<div class="grid">
  ${images.map(img => `
    <div class="tile">
      <img src="data:image/png;base64,${img.base64}" />
      <div class="label">Step ${img.index}</div>
    </div>
  `).join("")}
</div>
</body></html>`;

  const tilePage = await ctx.newPage();
  await tilePage.setViewportSize({ width: totalW, height: totalH });
  await tilePage.setContent(html, { waitUntil: "load" });
  await tilePage.screenshot({ path: outputPath, fullPage: true });
  await tilePage.close();
}

// ── flow persistence ────────────────────────────────────────────────────────
const FLOWS_DIR = resolve(sessionDir, "flows");

function saveFlowFiles(
  flowName: string,
  commands: { cmd: string; args: string[] }[],
): { json: string; script: string } {
  mkdirSync(FLOWS_DIR, { recursive: true });

  const jsonPath = join(FLOWS_DIR, `${flowName}.json`);
  writeFileSync(jsonPath, JSON.stringify(commands, null, 2));

  const scriptPath = join(FLOWS_DIR, `${flowName}.ts`);
  const lines = [
    `#!/usr/bin/env bun`,
    `// Flow: ${flowName}`,
    `// Recorded: ${new Date().toISOString().slice(0, 10)}`,
    `// Steps: ${commands.length}`,
    ``,
    `import { $ } from "bun";`,
    ``,
    `const CLI = "${resolve(import.meta.dir, "pw")}";`,
    `const SESSION = process.argv[2];`,
    `if (!SESSION) { console.error("Usage: bun ${flowName}.ts <session-id>"); process.exit(1); }`,
    `const S = "${resolve(sessionDir, "screenshots")}";`,
    ``,
  ];

  commands.forEach((c, i) => {
    const cmdStr = [c.cmd, ...c.args].join(" ");
    lines.push(`await $\`bun \${CLI} \${SESSION} ${cmdStr}\`;`);
    lines.push(`await $\`bun \${CLI} \${SESSION} screenshot \${S}/${flowName}-${i + 1}.png\`;`);
    lines.push(``);
  });

  lines.push(`console.log("Flow '${flowName}' complete. ${commands.length} steps executed.");`);
  writeFileSync(scriptPath, lines.join("\n"));

  return { json: jsonPath, script: scriptPath };
}

// ── HTTP server ─────────────────────────────────────────────────────────────
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (req.method !== "POST") return new Response("POST only", { status: 405 });
    try {
      const body = await req.json() as { cmd: string; args: string[]; commands?: { cmd: string; args: string[] }[] };
      if (body.cmd === "batch") {
        const result = await handleBatch(body.commands || [], body.args || []);
        return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (body.cmd === "saveflow") {
        const flowName = body.args?.[0];
        if (!flowName || !body.commands?.length) {
          return new Response("Error: saveflow requires a flow name and commands", { status: 400 });
        }
        const result = saveFlowFiles(flowName, body.commands);
        return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const result = await handleCommand(body.cmd, body.args || []);
      return new Response(result, { status: 200 });
    } catch (err: any) {
      return new Response(`Error: ${err.message}`, { status: 500 });
    }
  },
});

const port = server.port;
const sessionInfo = { sessionId, port, pid: process.pid, sessionDir: resolve(sessionDir) };
writeFileSync(join(SESSIONS_DIR, `${sessionId}.json`), JSON.stringify(sessionInfo));
console.log(JSON.stringify(sessionInfo));
