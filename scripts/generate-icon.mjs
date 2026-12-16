// Pure-Node PNG generator for assets/icon.png (128x128 RGBA cinema clapperboard + lens icon).
// Zero external dependencies — uses built-in node:zlib deflateSync.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const __dirname = dirname(fileURLToPath(import.meta.url))
const OUT_PATH = resolve(__dirname, '..', 'assets', 'icon.png')

const W = 128
const H = 128
const rgba = new Uint8Array(W * H * 4)

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function blendPixel(x, y, r, g, b, a) {
  if (x < 0 || x >= W || y < 0 || y >= H || a <= 0) return
  const idx = (y * W + x) * 4
  const srcA = clamp(a, 0, 1)
  const dstA = rgba[idx + 3] / 255
  const outA = srcA + dstA * (1 - srcA)
  if (outA <= 0) return
  rgba[idx] = Math.round((r * srcA + rgba[idx] * dstA * (1 - srcA)) / outA)
  rgba[idx + 1] = Math.round((g * srcA + rgba[idx + 1] * dstA * (1 - srcA)) / outA)
  rgba[idx + 2] = Math.round((b * srcA + rgba[idx + 2] * dstA * (1 - srcA)) / outA)
  rgba[idx + 3] = Math.round(outA * 255)
}

function sdfRoundedRect(px, py, cx, cy, hw, hh, r) {
  const dx = Math.abs(px - cx) - (hw - r)
  const dy = Math.abs(py - cy) - (hh - r)
  const ox = Math.max(dx, 0)
  const oy = Math.max(dy, 0)
  return Math.hypot(ox, oy) + Math.min(Math.max(dx, dy), 0) - r
}

for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const px = x + 0.5
    const py = y + 0.5

    // 1. Rounded dark slate badge background with subtle emerald/teal studio gradient
    const bgD = sdfRoundedRect(px, py, 64, 64, 58, 58, 22)
    if (bgD < 1) {
      const cov = clamp(0.5 - bgD, 0, 1)
      const gy = y / H
      const gx = x / W
      const r = 20 + gx * 14
      const g = 26 + gy * 18 + (1 - gx) * 8
      const b = 34 + gy * 24
      blendPixel(x, y, r, g, b, cov)

      // Subtle inner border ring
      if (bgD > -2.2) {
        const ring = clamp(1 - Math.abs(bgD + 1.0) / 1.2, 0, 1)
        blendPixel(x, y, 82, 165, 53, ring * 0.55)
      }
    }

    // 2. Clapperboard main body (lower slate rectangle)
    const bodyD = sdfRoundedRect(px, py, 64, 76, 38, 26, 8)
    if (bodyD < 1) {
      const cov = clamp(0.5 - bodyD, 0, 1)
      const grad = (py - 50) / 52
      blendPixel(x, y, 36 + grad * 10, 41 + grad * 12, 50 + grad * 14, cov)
      if (bodyD > -1.8) {
        const bRing = clamp(1 - Math.abs(bodyD + 0.8) / 1.0, 0, 1)
        blendPixel(x, y, 120, 134, 152, bRing * 0.45)
      }
    }

    // 3. Clapperboard top angled slate bar with cinema diagonal stripes
    const ang = -0.14
    const rx = (px - 28) * Math.cos(ang) - (py - 43) * Math.sin(ang) + 28
    const ry = (px - 28) * Math.sin(ang) + (py - 43) * Math.cos(ang) + 43
    const clapD = sdfRoundedRect(rx, ry, 64, 41, 38, 8.5, 4)
    if (clapD < 1) {
      const cov = clamp(0.5 - clapD, 0, 1)
      const stripePos = ((rx + ry * 0.9) % 22 + 22) % 22
      if (stripePos < 10.5) {
        // Cinema accent green-gold stripe
        blendPixel(x, y, 92, 196, 68, cov)
      } else {
        blendPixel(x, y, 224, 232, 240, cov * 0.92)
      }
    }

    // 4. Camera aperture / lens ring centered inside clapperboard body
    const distLens = Math.hypot(px - 64, py - 76)
    if (distLens < 20) {
      const outerCov = clamp(19.5 - distLens, 0, 1)
      blendPixel(x, y, 16, 20, 26, outerCov * 0.95)
      // Outer metallic lens rim
      if (distLens > 15.2 && distLens < 19.2) {
        const rim = clamp(1 - Math.abs(distLens - 17.2) / 2.0, 0, 1)
        blendPixel(x, y, 112, 210, 86, rim * 0.95)
      }
      // Inner optical glass radial glow
      if (distLens < 14.5) {
        const glassCov = clamp(14.5 - distLens, 0, 1)
        const f = distLens / 14.5
        blendPixel(x, y, 24 + (1 - f) * 28, 72 + (1 - f) * 90, 96 + (1 - f) * 80, glassCov * 0.85)
      }
      // Play triangle / cinema record center
      const tx = px - 64
      const ty = py - 76
      const inTri = tx >= -5 && tx <= 7 && Math.abs(ty) <= (7 - tx) * 0.62
      if (inTri) {
        blendPixel(x, y, 240, 248, 255, 0.95)
      }
      // Lens specular highlight dot
      const spec = Math.hypot(px - 58.5, py - 70.5)
      if (spec < 3.2) {
        blendPixel(x, y, 255, 255, 255, clamp((3.2 - spec) / 3.2, 0, 1) * 0.65)
      }
    }

    // 5. Red REC tally indicator in top-right of body
    const recD = Math.hypot(px - 92, py - 60)
    if (recD < 4.5) {
      const cov = clamp(4.5 - recD, 0, 1)
      blendPixel(x, y, 244, 78, 78, cov)
    }
  }
}

// CRC32 for PNG chunks
const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function encodePng(width, height, rgbaBuf) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const rawRows = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 4 + 1)
    rawRows[rowStart] = 0 // filter None
    rgbaBuf.subarray(y * width * 4, (y + 1) * width * 4).forEach((v, i) => {
      rawRows[rowStart + 1 + i] = v
    })
  }
  const compressed = deflateSync(rawRows, { level: 9 })

  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

mkdirSync(dirname(OUT_PATH), { recursive: true })
const png = encodePng(W, H, rgba)
writeFileSync(OUT_PATH, png)
console.log(`Generated ${OUT_PATH} (${png.length} bytes, ${W}x${H} RGBA)`)
