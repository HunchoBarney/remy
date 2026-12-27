import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { deflateSync, inflateSync } from "node:zlib"
import { repo } from "./cloud.mjs"

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

/**
 * Zero-dependency 8-bit PNG decoder using Node built-in zlib.
 * Supports color types 0 (Gray), 2 (RGB), 3 (Palette), 4 (Gray+Alpha), and 6 (RGBA)
 * and all 5 PNG scanline filters (None, Sub, Up, Average, Paeth).
 */
export function decodePng(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature")
  }
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0
  let palette = null
  let trns = null
  const idatChunks = []

  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii")
    const data = buf.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === "IHDR") {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === "PLTE") {
      palette = data
    } else if (type === "tRNS") {
      trns = data
    } else if (type === "IDAT") {
      idatChunks.push(data)
    } else if (type === "IEND") {
      break
    }
  }

  if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${bitDepth}`)
  if (interlace !== 0) throw new Error("Interlaced PNGs are not supported")

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
  if (!channels) throw new Error(`Unsupported PNG color type: ${colorType}`)

  const raw = inflateSync(Buffer.concat(idatChunks))
  const stride = width * channels
  const expected = height * (stride + 1)
  if (raw.length < expected) throw new Error(`Truncated PNG image data: got ${raw.length}, expected ${expected}`)

  const unpacked = new Uint8Array(height * stride)
  for (let y = 0; y < height; y++) {
    const rowIn = y * (stride + 1)
    const filter = raw[rowIn]
    const rowOut = y * stride
    const prevOut = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const byte = raw[rowIn + 1 + x]
      const a = x >= channels ? unpacked[rowOut + x - channels] : 0
      const b = y > 0 ? unpacked[prevOut + x] : 0
      const c = (y > 0 && x >= channels) ? unpacked[prevOut + x - channels] : 0
      let value
      if (filter === 0) value = byte
      else if (filter === 1) value = (byte + a) & 0xff
      else if (filter === 2) value = (byte + b) & 0xff
      else if (filter === 3) value = (byte + ((a + b) >>> 1)) & 0xff
      else if (filter === 4) value = (byte + paeth(a, b, c)) & 0xff
      else throw new Error(`Unknown PNG filter type: ${filter}`)
      unpacked[rowOut + x] = value
    }
  }

  if (colorType === 6) return { width, height, data: unpacked }

  const rgba = new Uint8Array(width * height * 4)
  const pixels = width * height
  if (colorType === 2) {
    for (let i = 0, s = 0, d = 0; i < pixels; i++, s += 3, d += 4) {
      rgba[d] = unpacked[s]
      rgba[d + 1] = unpacked[s + 1]
      rgba[d + 2] = unpacked[s + 2]
      rgba[d + 3] = 255
    }
  } else if (colorType === 0) {
    for (let i = 0, d = 0; i < pixels; i++, d += 4) {
      const v = unpacked[i]
      rgba[d] = v; rgba[d + 1] = v; rgba[d + 2] = v; rgba[d + 3] = 255
    }
  } else if (colorType === 4) {
    for (let i = 0, s = 0, d = 0; i < pixels; i++, s += 2, d += 4) {
      const v = unpacked[s]
      rgba[d] = v; rgba[d + 1] = v; rgba[d + 2] = v; rgba[d + 3] = unpacked[s + 1]
    }
  } else if (colorType === 3) {
    if (!palette) throw new Error("Palette PNG missing PLTE chunk")
    for (let i = 0, d = 0; i < pixels; i++, d += 4) {
      const idx = unpacked[i]
      rgba[d] = palette[idx * 3]
      rgba[d + 1] = palette[idx * 3 + 1]
      rgba[d + 2] = palette[idx * 3 + 2]
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255
    }
  }
  return { width, height, data: rgba }
}

function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, "ascii")
  data.copy(out, 8)
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

/**
 * Zero-dependency RGBA PNG encoder using Node built-in zlib.
 */
export function encodePng(width, height, rgba) {
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const stride = width * 4
  const raw = Buffer.allocUnsafe(height * (stride + 1))
  for (let y = 0; y < height; y++) {
    const outRow = y * (stride + 1)
    raw[outRow] = 0 // filter: None
    const inRow = y * stride
    raw.set(rgba.subarray(inRow, inRow + stride), outRow + 1)
  }

  const compressed = deflateSync(raw, { level: 6 })
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ])
}

/**
 * Fast pixel-diff comparison between two PNG buffers.
 * Computes exact changed pixel count & ratio, and generates an RGBA diff PNG when mismatching.
 */
export function diffPngBuffers(actualBuffer, baselineBuffer, { channelTolerance = 12, maxDiffRatio = 0.01 } = {}) {
  const a = decodePng(actualBuffer)
  const b = decodePng(baselineBuffer)
  if (a.width !== b.width || a.height !== b.height) {
    return {
      match: false,
      dimensionMismatch: true,
      diffPixels: a.width * a.height,
      totalPixels: a.width * a.height,
      diffRatio: 1,
      actualSize: { width: a.width, height: a.height },
      baselineSize: { width: b.width, height: b.height },
      diffPng: null,
    }
  }

  const totalPixels = a.width * a.height
  const ad = a.data
  const bd = b.data
  let diffPixels = 0

  for (let i = 0; i < ad.length; i += 4) {
    if (
      Math.abs(ad[i] - bd[i]) > channelTolerance ||
      Math.abs(ad[i + 1] - bd[i + 1]) > channelTolerance ||
      Math.abs(ad[i + 2] - bd[i + 2]) > channelTolerance ||
      Math.abs(ad[i + 3] - bd[i + 3]) > channelTolerance
    ) {
      diffPixels++
    }
  }

  const diffRatio = totalPixels > 0 ? diffPixels / totalPixels : 0
  const match = diffRatio <= maxDiffRatio
  let diffPng = null

  if (!match) {
    const out = new Uint8Array(ad.length)
    for (let i = 0; i < ad.length; i += 4) {
      const changed =
        Math.abs(ad[i] - bd[i]) > channelTolerance ||
        Math.abs(ad[i + 1] - bd[i + 1]) > channelTolerance ||
        Math.abs(ad[i + 2] - bd[i + 2]) > channelTolerance ||
        Math.abs(ad[i + 3] - bd[i + 3]) > channelTolerance
      if (changed) {
        out[i] = 255
        out[i + 1] = 36
        out[i + 2] = 128
        out[i + 3] = 255
      } else {
        const luma = Math.round((ad[i] * 0.299 + ad[i + 1] * 0.587 + ad[i + 2] * 0.114) * 0.35)
        out[i] = luma
        out[i + 1] = luma
        out[i + 2] = luma
        out[i + 3] = 255
      }
    }
    diffPng = encodePng(a.width, a.height, out)
  }

  return {
    match,
    dimensionMismatch: false,
    diffPixels,
    totalPixels,
    diffRatio,
    actualSize: { width: a.width, height: a.height },
    baselineSize: { width: b.width, height: b.height },
    diffPng,
  }
}

const slugify = (value) => String(value).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")

/**
 * Runs structural DOM, layout, visibility, overlap, and hit-test checks on the current page.
 */
export async function auditLayout(page, { mustBeReachable = [], expectArea } = {}) {
  return page.evaluate(({ mustBeReachable, expectArea }) => {
    const issues = []
    const vw = window.innerWidth
    const vh = window.innerHeight

    const isVisible = (el) => {
      if (!el || !el.isConnected) return false
      const style = getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) < 0.05) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0.5 && rect.height > 0.5
    }

    const overlaps = (a, b, pad = 1) =>
      a.left < b.right - pad && a.right > b.left + pad && a.top < b.bottom - pad && a.bottom > b.top + pad

    const labelOf = (el) =>
      (el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.textContent || el.tagName).trim().replace(/\s+/g, " ").slice(0, 50)

    // 1. Shell & primary content presence
    const shell = document.querySelector("[data-shell=next]")
    if (!shell) {
      issues.push("Missing NextApp shell ([data-shell=next])")
      return { issues, metrics: { vw, vh, area: null } }
    }
    const area = shell.getAttribute("data-area")
    if (expectArea && area !== expectArea) {
      issues.push(`Expected area "${expectArea}", found "${area}"`)
    }

    const main = shell.querySelector("main") || document.querySelector("main")
    if (!main || !isVisible(main)) {
      issues.push("Primary <main> region is missing or hidden")
    } else {
      const mRect = main.getBoundingClientRect()
      if (mRect.width < 200 || mRect.height < 180) {
        issues.push(`Primary <main> region collapsed (${Math.round(mRect.width)}x${Math.round(mRect.height)})`)
      }
      const text = (main.innerText || "").trim()
      const interactive = main.querySelectorAll("button, textarea, input, [role=button], [role=option], [role=grid], canvas, svg").length
      if (!text && interactive === 0) {
        issues.push("Primary <main> region has no visible content or controls")
      }
      if (/Something went wrong|Unexpected Application Error|Cannot read properties of/i.test(text)) {
        issues.push("Error boundary text visible in <main>: " + text.slice(0, 120))
      }
    }

    // 2. Zero horizontal overflow on document root and shell
    const docOverflow = document.documentElement.scrollWidth - vw
    if (docOverflow > 2) {
      issues.push(`Horizontal document overflow: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${vw}`)
    }
    const shellOverflow = shell.scrollWidth - shell.clientWidth
    if (shellOverflow > 2) {
      issues.push(`Horizontal shell overflow: scrollWidth=${shell.scrollWidth} > clientWidth=${shell.clientWidth}`)
    }

    // 3. Navigation rail buttons: inside viewport, non-zero, non-overlapping
    const rail = document.querySelector('nav[aria-label="Areas"]')
    const railRects = []
    if (rail && isVisible(rail)) {
      for (const btn of rail.querySelectorAll("button")) {
        if (!isVisible(btn)) continue
        const r = btn.getBoundingClientRect()
        if (r.left < -2 || r.right > vw + 2 || r.top < -2 || r.bottom > vh + 2) {
          issues.push(`Rail button "${labelOf(btn)}" clipped outside viewport`)
        }
        for (const prev of railRects) {
          if (overlaps(r, prev.rect, 1)) {
            issues.push(`Rail button "${labelOf(btn)}" overlaps "${prev.label}"`)
          }
        }
        railRects.push({ label: labelOf(btn), rect: r })
      }
    }

    // 4. Active overlay detection (dialogs, command palette, popovers)
    const openOverlay = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [cmdk-dialog]')].find(isVisible)

    // 5. Visible notices/toasts must never cover composers or visible interactive buttons
    const toasts = [...document.querySelectorAll("[data-sonner-toast]")].filter((el) => {
      if (!isVisible(el)) return false
      return getComputedStyle(el).pointerEvents !== "none"
    })

    const composers = [...document.querySelectorAll("textarea, [data-box]")].filter(isVisible)
    for (const toast of toasts) {
      const tr = toast.getBoundingClientRect()
      for (const box of composers) {
        if (overlaps(tr, box.getBoundingClientRect(), 2)) {
          issues.push(`Toast "${labelOf(toast)}" overlaps composer "${labelOf(box)}"`)
        }
      }
    }

    // Check visible composer reachability & clipping (when no modal dialog is intentionally covering the page)
    for (const ta of document.querySelectorAll("textarea")) {
      if (!isVisible(ta)) continue
      const r = ta.getBoundingClientRect()
      if (r.right > vw + 2 || r.left < -2 || r.bottom > vh + 2 || r.top < -2) {
        issues.push(`Textbox "${labelOf(ta)}" clipped outside viewport (${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)})`)
        continue
      }
      if (!openOverlay || openOverlay.contains(ta)) {
        const cx = Math.min(vw - 2, Math.max(2, r.left + r.width / 2))
        const cy = Math.min(vh - 2, Math.max(2, r.top + r.height / 2))
        const hit = document.elementFromPoint(cx, cy)
        const box = ta.closest("[data-box]") || ta
        if (hit && !ta.contains(hit) && !box.contains(hit) && !hit.contains(ta)) {
          issues.push(`Textbox "${labelOf(ta)}" covered by <${hit.tagName.toLowerCase()}> "${labelOf(hit)}"`)
        }
      }
    }

    // 6. Check primary buttons in shell header and active dialogs for clipping or toast coverage
    const primaryScope = openOverlay ? [openOverlay] : [shell.querySelector(":scope > header")].filter(Boolean)
    for (const scope of primaryScope) {
      for (const btn of scope.querySelectorAll("button")) {
        if (!isVisible(btn)) continue
        const r = btn.getBoundingClientRect()
        if (r.width < 4 || r.height < 4) continue
        if (r.left < -2 || r.right > vw + 2 || r.top < -2 || r.bottom > vh + 2) {
          issues.push(`Primary button "${labelOf(btn)}" clipped outside viewport`)
          continue
        }
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const hit = document.elementFromPoint(cx, cy)
        if (hit && hit.closest("[data-sonner-toast]")) {
          issues.push(`Primary button "${labelOf(btn)}" covered by toast notification`)
        }
      }
    }

    // 7. Caller-supplied critical reachability selectors
    for (const selector of mustBeReachable) {
      const el = document.querySelector(selector)
      if (!el || !isVisible(el)) {
        issues.push(`Required element not visible: ${selector}`)
        continue
      }
      const r = el.getBoundingClientRect()
      const cx = Math.min(vw - 2, Math.max(2, r.left + r.width / 2))
      const cy = Math.min(vh - 2, Math.max(2, r.top + r.height / 2))
      const hit = document.elementFromPoint(cx, cy)
      if (!hit || (!el.contains(hit) && !hit.contains(el))) {
        issues.push(`Required element "${selector}" is obscured by "${hit ? labelOf(hit) : "nothing"}"`)
      }
    }

    return {
      issues,
      metrics: {
        vw,
        vh,
        area,
        theme: document.documentElement.classList.contains("dark") ? "dark" : "light",
        railButtons: railRects.length,
        composers: composers.length,
        toasts: toasts.length,
      },
    }
  }, { mustBeReachable, expectArea })
}

/**
 * Validates a UI state on `session`:
 *  - zero pageerror / console.error
 *  - structural layout & visibility health (overflow, clipping, toast overlaps, reachability)
 *  - per-step timing budget
 *  - optional PNG capture & zero-dependency pixel-diff against baselines
 */
export async function validateState(session, stateName, {
  flowName = "flow",
  shotsDir = join(repo, "e2e/shots/flows"),
  baselinesDir = join(repo, "e2e/baselines/flows"),
  visualCheck = false,
  updateBaselines = false,
  saveShots = false,
  channelTolerance = 12,
  maxDiffRatio = 0.01,
  budgetMs = 15_000,
  stepMs = 0,
  expectArea,
  mustBeReachable = [],
  mask = [],
} = {}) {
  const t0 = performance.now()
  const failures = []

  // 1. Runtime browser errors
  if (session.errors.length > 0) {
    failures.push(...session.errors.map((e) => "Browser error: " + e))
  }

  // 2. Structural layout audit
  const audit = await auditLayout(session.page, { expectArea, mustBeReachable })
  if (audit.issues.length > 0) {
    failures.push(...audit.issues)
  }

  // 3. Per-step timing budget
  if (budgetMs > 0 && stepMs > budgetMs) {
    failures.push(`Step timing exceeded budget: ${stepMs}ms > ${budgetMs}ms`)
  }

  // 4. Optional PNG screenshot & pixel-diff comparison
  let visual = null
  const safeFlow = slugify(flowName)
  const safeState = slugify(stateName)
  const needsPng = visualCheck || updateBaselines || saveShots || failures.length > 0

  if (needsPng && !session.page.isClosed()) {
    if (visualCheck || updateBaselines) {
      if (expectArea === "calendar") {
        const rail = session.page.locator('section[aria-label="Next"], section[aria-label="Free time"]')
        await rail.locator('[data-slot="skeleton"]:visible').first().waitFor({ state: "hidden", timeout: 5_000 })
      }
      await session.page.evaluate(() => document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))).catch(() => {})
    }
    const png = await session.page.screenshot({
      type: "png", animations: "disabled", mask,
      style: visualCheck || updateBaselines ? "[data-sonner-toaster] { visibility: hidden !important; }" : undefined,
    })
    const baselinePath = join(baselinesDir, safeFlow, safeState + ".png")

    if (updateBaselines) {
      mkdirSync(dirname(baselinePath), { recursive: true })
      writeFileSync(baselinePath, png)
      visual = { status: "updated", baselinePath, diffRatio: 0 }
    } else if (visualCheck) {
      if (!existsSync(baselinePath)) {
        visual = { status: "no-baseline", baselinePath, diffRatio: null }
        failures.push(`Missing visual baseline: ${baselinePath}`)
      } else {
        const baseline = readFileSync(baselinePath)
        const diff = png.equals(baseline)
          ? { match: true, diffRatio: 0, diffPixels: 0, totalPixels: png.readUInt32BE(16) * png.readUInt32BE(20) }
          : diffPngBuffers(png, baseline, { channelTolerance, maxDiffRatio })
        visual = {
          status: diff.match ? "match" : "mismatch",
          baselinePath,
          diffRatio: diff.diffRatio,
          diffPixels: diff.diffPixels,
          totalPixels: diff.totalPixels,
        }
        if (!diff.match) {
          mkdirSync(shotsDir, { recursive: true })
          const actualPath = join(shotsDir, `${safeFlow}--${safeState}--actual.png`)
          const diffPath = join(shotsDir, `${safeFlow}--${safeState}--diff.png`)
          writeFileSync(actualPath, png)
          if (diff.diffPng) writeFileSync(diffPath, diff.diffPng)
          visual.actualPath = actualPath
          visual.diffPath = diffPath
          failures.push(
            diff.dimensionMismatch
              ? `Visual size mismatch vs baseline (${diff.actualSize.width}x${diff.actualSize.height} vs ${diff.baselineSize.width}x${diff.baselineSize.height})`
              : `Visual diff ${(diff.diffRatio * 100).toFixed(2)}% > ${(maxDiffRatio * 100).toFixed(2)}% (${diffPath})`
          )
        }
      }
    }

    if (saveShots) {
      mkdirSync(shotsDir, { recursive: true })
      const shotPath = join(shotsDir, `${safeFlow}--${safeState}.png`)
      writeFileSync(shotPath, png)
      visual = { ...(visual ?? { status: "saved" }), shotPath }
    } else if (failures.length > 0 && !visual?.actualPath) {
      mkdirSync(shotsDir, { recursive: true })
      const failPath = join(shotsDir, `${safeFlow}--${safeState}--fail.png`)
      writeFileSync(failPath, png)
      visual = { ...(visual ?? { status: "failed" }), failPath }
    }
  }

  const auditMs = Math.round(performance.now() - t0)
  return {
    name: stateName,
    ok: failures.length === 0,
    failures,
    stepMs,
    auditMs,
    metrics: audit.metrics,
    visual,
  }
}

/** Saves an ad-hoc failure screenshot when a flow throws before/between state checks. */
export async function saveFailureShot(page, flowName, label = "error", shotsDir = join(repo, "e2e/shots/flows")) {
  if (!page || page.isClosed()) return null
  mkdirSync(shotsDir, { recursive: true })
  const outPath = join(shotsDir, `${slugify(flowName)}--${slugify(label)}--fail.png`)
  await page.screenshot({ path: outPath, type: "png" }).catch(() => null)
  return outPath
}
