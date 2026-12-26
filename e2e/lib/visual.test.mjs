import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { decodePng, diffPngBuffers, encodePng, validateState } from "./visual.mjs"

function solidRgba(width, height, [r, g, b, a = 255]) {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r
    data[i + 1] = g
    data[i + 2] = b
    data[i + 3] = a
  }
  return data
}

test("encodePng and decodePng round-trip exact RGBA pixel values", () => {
  const width = 8, height = 6
  const rgba = new Uint8Array(width * height * 4)
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37) & 0xff
  const png = encodePng(width, height, rgba)
  const decoded = decodePng(png)
  assert.equal(decoded.width, width)
  assert.equal(decoded.height, height)
  assert.deepEqual(decoded.data, rgba)
})

test("diffPngBuffers reports zero diff on identical images and respects channelTolerance", () => {
  const a = encodePng(10, 10, solidRgba(10, 10, [100, 120, 140, 255]))
  const b = encodePng(10, 10, solidRgba(10, 10, [105, 118, 144, 255]))
  const exact = diffPngBuffers(a, a)
  assert.equal(exact.match, true)
  assert.equal(exact.diffPixels, 0)
  assert.equal(exact.diffRatio, 0)
  assert.equal(exact.diffPng, null)

  const withinTol = diffPngBuffers(a, b, { channelTolerance: 10, maxDiffRatio: 0.01 })
  assert.equal(withinTol.match, true)
  assert.equal(withinTol.diffPixels, 0)

  const outsideTol = diffPngBuffers(a, b, { channelTolerance: 2, maxDiffRatio: 0.01 })
  assert.equal(outsideTol.match, false)
  assert.equal(outsideTol.diffPixels, 100)
  assert.equal(outsideTol.diffRatio, 1)
  assert.ok(outsideTol.diffPng && decodePng(outsideTol.diffPng).width === 10)
})

test("diffPngBuffers computes exact partial diff ratio and encodes diff PNG", () => {
  const base = solidRgba(10, 10, [30, 30, 30, 255])
  const changed = new Uint8Array(base)
  // Flip 5 pixels (5% of 100 pixels)
  for (let p = 0; p < 5; p++) {
    changed[p * 4] = 240
    changed[p * 4 + 1] = 240
    changed[p * 4 + 2] = 240
  }
  const res = diffPngBuffers(encodePng(10, 10, changed), encodePng(10, 10, base), { channelTolerance: 12, maxDiffRatio: 0.01 })
  assert.equal(res.match, false)
  assert.equal(res.dimensionMismatch, false)
  assert.equal(res.diffPixels, 5)
  assert.equal(res.totalPixels, 100)
  assert.equal(res.diffRatio, 0.05)
  const diffImg = decodePng(res.diffPng)
  assert.equal(diffImg.width, 10)
  assert.equal(diffImg.height, 10)
  // First 5 pixels highlighted magenta
  assert.deepEqual([diffImg.data[0], diffImg.data[1], diffImg.data[2]], [255, 36, 128])
})

test("diffPngBuffers detects dimension mismatches cleanly", () => {
  const small = encodePng(4, 4, solidRgba(4, 4, [0, 0, 0, 255]))
  const large = encodePng(8, 4, solidRgba(8, 4, [0, 0, 0, 255]))
  const res = diffPngBuffers(small, large)
  assert.equal(res.match, false)
  assert.equal(res.dimensionMismatch, true)
  assert.equal(res.diffRatio, 1)
})

test("visual checks require a baseline, allow small variations, and save actual and diff PNGs on failure", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "flow-visual-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rgba = solidRgba(10, 10, [100, 120, 140])
  const page = {
    isClosed: () => false,
    evaluate: async () => ({ issues: [], metrics: {} }),
    screenshot: async () => encodePng(10, 10, rgba),
  }
  const check = (updateBaselines = false) => validateState({ page, errors: [] }, "state", {
    baselinesDir: join(dir, "baselines"), shotsDir: join(dir, "shots"), updateBaselines, visualCheck: !updateBaselines,
  })
  const missing = await check()
  assert.equal(missing.ok, false)
  assert.equal(missing.visual.status, "no-baseline")
  assert.equal((await check(true)).visual.status, "updated")
  assert.equal((await check()).visual.diffPixels, 0)
  rgba[0] += 13
  rgba[4] += 12
  const within = await check()
  assert.equal(within.ok, true)
  assert.equal(within.visual.diffRatio, 0.01)
  rgba[4]++
  const over = await check()
  assert.equal(over.ok, false)
  assert.equal(over.visual.diffRatio, 0.02)
  assert.deepEqual(readFileSync(over.visual.actualPath), await page.screenshot())
  assert.equal(decodePng(readFileSync(over.visual.diffPath)).width, 10)
})
