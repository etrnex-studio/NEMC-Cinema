/**
 * M4 Overlay Engine: 3D world-to-screen projection, commercial HTML/CSS/SVG offscreen rendering
 * (via Workbench `ui:offscreen-renderer` with zero-dependency SVG fallback), and
 * `@etrnex-studio/jsonui-engine` JSON UI PNG rasterization.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'

const DEG2RAD = Math.PI / 180

/** Escape HTML special characters for safe template interpolation. */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Project a 3D Minecraft Bedrock world coordinate into 2D screen pixel coordinates.
 * Matches Bedrock camera convention: pitch>0 looks down, yaw=0 faces +Z, yaw=90 faces -X.
 */
export function projectWorldToScreen(worldPos, cameraPose, width, height) {
  if (!Array.isArray(worldPos) || worldPos.length !== 3 || !cameraPose?.pos || !cameraPose?.rot) {
    return { visible: false, x: width * 0.5, y: height * 0.5, depth: 0, ndcX: 0, ndcY: 0 }
  }
  const dx = Number(worldPos[0]) - Number(cameraPose.pos[0])
  const dy = Number(worldPos[1]) - Number(cameraPose.pos[1])
  const dz = Number(worldPos[2]) - Number(cameraPose.pos[2])

  const pitchRad = Number(cameraPose.rot[0] || 0) * DEG2RAD
  const yawRad = Number(cameraPose.rot[1] || 0) * DEG2RAD
  const rollRad = Number(cameraPose.rot[2] || 0) * DEG2RAD

  // Camera forward unit vector in Bedrock coordinates
  const cp = Math.cos(pitchRad)
  const fx = -Math.sin(yawRad) * cp
  const fy = -Math.sin(pitchRad)
  const fz = Math.cos(yawRad) * cp

  // Screen-right unit vector (cross(worldUp, forward) or horizontal perpendicular)
  let rx = -fz
  let ry = 0
  let rz = fx
  const rLen = Math.hypot(rx, rz)
  if (rLen < 1e-6) {
    // At pitch = ±90°, non-singular limit of (-fz, 0, fx)/cos(pitch) is (-cos(yaw), 0, -sin(yaw)).
    rx = -Math.cos(yawRad)
    ry = 0
    rz = -Math.sin(yawRad)
  } else {
    rx /= rLen
    rz /= rLen
  }

  // Camera up unit vector = cross(right, forward) -> wait: in LH/RH check:
  // If forward=(0,0,1) (+Z), right=(-1,0,0) (-X is to the right when facing +Z in MC! Wait: East is +X, South is +Z. Facing South (+Z), West (-X) is to your RIGHT!).
  // cross(forward, right) = (0,0,1) x (-1,0,0) = (0, -1, 0), so up = cross(right, forward) = (-1,0,0) x (0,0,1) = (0, +1, 0)!
  let ux = ry * fz - rz * fy
  let uy = rz * fx - rx * fz
  let uz = rx * fy - ry * fx

  // Apply camera roll around forward axis
  if (Math.abs(rollRad) > 1e-6) {
    const cr = Math.cos(rollRad)
    const sr = Math.sin(rollRad)
    const nrx = rx * cr + ux * sr
    const nry = ry * cr + uy * sr
    const nrz = rz * cr + uz * sr
    const nux = ux * cr - rx * sr
    const nuy = uy * cr - ry * sr
    const nuz = uz * cr - rz * sr
    rx = nrx; ry = nry; rz = nrz
    ux = nux; uy = nuy; uz = nuz
  }

  const camZ = dx * fx + dy * fy + dz * fz
  const camX = dx * rx + dy * ry + dz * rz
  const camY = dx * ux + dy * uy + dz * uz

  if (camZ <= 0.05) {
    return { visible: false, x: -9999, y: -9999, depth: camZ, ndcX: 0, ndcY: 0 }
  }

  const fovDeg = Math.max(30, Math.min(110, Number(cameraPose.fov || 70)))
  const tanHalfY = Math.tan((fovDeg * 0.5) * DEG2RAD)
  const aspect = Math.max(0.1, Number(width) / Math.max(1, Number(height)))
  const tanHalfX = tanHalfY * aspect

  const ndcX = camX / (camZ * tanHalfX)
  const ndcY = camY / (camZ * tanHalfY)
  const x = (0.5 + 0.5 * ndcX) * width
  const y = (0.5 - 0.5 * ndcY) * height
  const visible = Math.abs(ndcX) <= 1.25 && Math.abs(ndcY) <= 1.25

  return { visible, x, y, depth: camZ, ndcX, ndcY }
}

// Pure-Node zero-dependency lossless RGBA PNG encoder (uses node:zlib deflateSync + IEEE CRC32)
const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    }
    tbl[n] = c >>> 0
  }
  return tbl
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(typeStr, dataBuf) {
  const typeBuf = Buffer.from(typeStr, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(dataBuf.length, 0)
  const crcInput = Buffer.concat([typeBuf, dataBuf])
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(crcInput), 0)
  return Buffer.concat([lenBuf, crcInput, crcBuf])
}

/** Encode raw RGBA8 Uint8Array/Buffer directly to a lossless transparent PNG Buffer. */
export function encodeRgbaToPng(rgba, width, height) {
  const w = Math.max(1, Math.round(Number(width) || 1))
  const h = Math.max(1, Math.round(Number(height) || 1))
  const src = Buffer.isBuffer(rgba) ? rgba : Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength)
  const stride = w * 4
  if (src.length < stride * h) {
    throw new Error(`RGBA 缓冲区字节不足 (${src.length} < ${stride * h})`)
  }
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0 // PNG filter type 0 (None)
    src.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const idat = deflateSync(raw, { level: 6 })
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))])
}

/** Built-in commercial graphic-design HTML templates (100% offline, transparent, supports window.onCinemaFrame). */
export function buildOverlayTemplateHtml(overlay, width = 1920, height = 1080) {
  const src = overlay?.source || {}
  if (src.template === 'custom' && typeof src.html === 'string' && src.html.trim()) {
    return src.html
  }
  const title = escapeHtml(src.title || overlay?.name || 'NEMC Cinema')
  const subtitle = escapeHtml(src.subtitle || '')
  const badge = escapeHtml(src.badge || '')
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(src.accentColor || '')) ? src.accentColor : '#5b9bff'
  const template = src.template || 'lower_third'
  const scale = Math.max(0.5, Math.min(2.5, (Number(width) / 1920) * (Number(overlay?.anchor?.scale) || 1)))

  if (template === 'title_card') {
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{width:100%;height:100%;background:transparent;overflow:hidden;font-family:"Microsoft YaHei UI","PingFang SC","Segoe UI",sans-serif}
      .stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;pointer-events:none}
      .wrap{text-align:center;transform:scale(${scale.toFixed(3)});will-change:transform,opacity}
      .badge{display:${badge ? 'inline-block' : 'none'};font-size:15px;letter-spacing:.28em;text-transform:uppercase;color:${accent};font-weight:700;margin-bottom:14px;text-shadow:0 2px 12px rgba(0,0,0,.65)}
      .title{font-size:64px;font-weight:800;letter-spacing:.08em;color:#f6f9ff;line-height:1.15;text-shadow:0 6px 28px rgba(0,0,0,.78),0 2px 6px rgba(0,0,0,.85)}
      .rule{width:140px;height:2px;margin:18px auto;background:linear-gradient(90deg,transparent,${accent},transparent)}
      .sub{display:${subtitle ? 'block' : 'none'};font-size:24px;font-weight:400;letter-spacing:.14em;color:rgba(232,240,255,.88);text-shadow:0 3px 16px rgba(0,0,0,.82)}
    </style></head><body><div class="stage"><div class="wrap" id="el">
      <div class="badge">${badge}</div>
      <div class="title">${title}</div>
      <div class="rule"></div>
      <div class="sub">${subtitle}</div>
    </div></div><script>
      window.onCinemaFrame = function(ctx){
        var el = document.getElementById('el');
        if(!el || !ctx) return;
        var p = Math.max(0, Math.min(1, Number(ctx.localProgress || 0)));
        var easeIn = Math.min(1, p / 0.14);
        var easeOut = Math.min(1, (1 - p) / 0.14);
        var alpha = Math.min(easeIn, easeOut);
        var dy = (1 - easeIn) * 18;
        el.style.opacity = alpha.toFixed(4);
        el.style.transform = 'scale(${scale.toFixed(3)}) translateY(' + dy.toFixed(1) + 'px)';
      };
    </script></body></html>`
  }

  if (template === 'machine_callout') {
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{width:100%;height:100%;background:transparent;overflow:hidden;font-family:"Microsoft YaHei UI","PingFang SC","Segoe UI",sans-serif}
      .pin{position:fixed;left:50%;top:50%;transform:translate(-14px,-50%) scale(${scale.toFixed(3)});display:flex;align-items:center;gap:12px}
      .dot{width:14px;height:14px;border-radius:50%;background:${accent};box-shadow:0 0 0 4px rgba(255,255,255,.22),0 0 18px ${accent}}
      .line{width:46px;height:2px;background:linear-gradient(90deg,${accent},rgba(255,255,255,.78))}
      .card{padding:10px 18px;border-left:3px solid ${accent};background:rgba(12,16,24,.76);backdrop-filter:blur(6px);color:#f3f7ff;box-shadow:0 10px 30px rgba(0,0,0,.45)}
      .badge{display:${badge ? 'block' : 'none'};font-size:11px;letter-spacing:.18em;color:${accent};font-weight:700;margin-bottom:3px}
      .title{font-size:22px;font-weight:700;letter-spacing:.04em;white-space:nowrap}
      .sub{display:${subtitle ? 'block' : 'none'};font-size:13px;color:rgba(218,228,246,.82);margin-top:2px;white-space:nowrap}
    </style></head><body><div class="pin" id="el">
      <div class="dot"></div><div class="line"></div>
      <div class="card"><div class="badge">${badge}</div><div class="title">${title}</div><div class="sub">${subtitle}</div></div>
    </div><script>
      window.onCinemaFrame = function(ctx){
        var el = document.getElementById('el');
        if(!el || !ctx) return;
        if(ctx.anchorScreen){
          if(!ctx.anchorScreen.visible){ el.style.opacity='0'; return; }
          el.style.left = ctx.anchorScreen.x.toFixed(1) + 'px';
          el.style.top = ctx.anchorScreen.y.toFixed(1) + 'px';
        }
        el.style.opacity = '1';
      };
    </script></body></html>`
  }

  if (template === 'cinematic_bar') {
    const barH = Math.round(height * 0.085)
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      *{box-sizing:border-box;margin:0;padding:0}
      html,body{width:100%;height:100%;background:transparent;overflow:hidden;font-family:"Microsoft YaHei UI","Consolas",sans-serif}
      .bar{position:fixed;left:0;right:0;height:${barH}px;background:rgba(6,8,12,.94);display:flex;align-items:center;justify-content:space-between;padding:0 48px}
      .top{top:0;border-bottom:1px solid rgba(255,255,255,.08)}
      .bot{bottom:0;border-top:1px solid rgba(255,255,255,.08)}
      .lbl{font-size:14px;letter-spacing:.22em;color:rgba(220,230,248,.75);text-transform:uppercase}
      .acc{color:${accent};font-weight:700}
    </style></head><body>
      <div class="bar top"><span class="lbl"><span class="acc">■</span> ${badge || title}</span><span class="lbl">${subtitle}</span></div>
      <div class="bar bot"><span class="lbl">${title}</span><span class="lbl" id="tc">00:00.00</span></div>
      <script>
        window.onCinemaFrame = function(ctx){
          var tc = document.getElementById('tc');
          if(tc && ctx && typeof ctx.t === 'number'){
            var s = Math.max(0, ctx.t);
            var mm = String(Math.floor(s/60)).padStart(2,'0');
            var ss = (s%60).toFixed(2).padStart(5,'0');
            tc.textContent = mm + ':' + ss;
          }
        };
      </script></body></html>`
  }

  // Default: broadcast-grade lower_third
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0;padding:0}
    html,body{width:100%;height:100%;background:transparent;overflow:hidden;font-family:"Microsoft YaHei UI","PingFang SC","Segoe UI",sans-serif}
    .lt{position:fixed;left:76px;bottom:84px;display:flex;align-items:stretch;transform-origin:left bottom;transform:scale(${scale.toFixed(3)});will-change:transform,opacity}
    .bar{width:4px;background:${accent};box-shadow:0 0 14px ${accent}}
    .body{padding:10px 26px 12px 20px;background:linear-gradient(90deg,rgba(10,14,22,.82) 0%,rgba(10,14,22,.56) 72%,rgba(10,14,22,0) 100%)}
    .badge{display:${badge ? 'block' : 'none'};font-size:13px;letter-spacing:.22em;text-transform:uppercase;color:${accent};font-weight:700;margin-bottom:4px}
    .title{font-size:34px;font-weight:800;letter-spacing:.05em;color:#f5f9ff;line-height:1.18;text-shadow:0 3px 14px rgba(0,0,0,.72)}
    .sub{display:${subtitle ? 'block' : 'none'};font-size:17px;font-weight:400;letter-spacing:.08em;color:rgba(222,232,248,.86);margin-top:4px;text-shadow:0 2px 10px rgba(0,0,0,.7)}
  </style></head><body><div class="lt" id="el">
    <div class="bar"></div>
    <div class="body"><div class="badge">${badge}</div><div class="title">${title}</div><div class="sub">${subtitle}</div></div>
  </div><script>
    window.onCinemaFrame = function(ctx){
      var el = document.getElementById('el');
      if(!el || !ctx) return;
      var p = Math.max(0, Math.min(1, Number(ctx.localProgress || 0)));
      var easeIn = Math.min(1, p / 0.12);
      var easeOut = Math.min(1, (1 - p) / 0.12);
      el.style.opacity = Math.min(easeIn, easeOut).toFixed(4);
      el.style.transform = 'scale(${scale.toFixed(3)}) translateX(' + ((1 - easeIn) * -28).toFixed(1) + 'px)';
    };
  </script></body></html>`
}

/**
 * Pure-Node fallback RGBA graphic rasterizer when Workbench host `ui:offscreen-renderer`
 * is unavailable (e.g. headless unit tests or older Workbench build). Draws a clean
 * alpha-transparent lower-third / callout bar directly into RGBA pixels -> lossless PNG.
 */
export function renderFallbackGraphicPng(overlay, width = 1280, height = 720) {
  const w = Math.max(160, Math.min(3840, Math.round(Number(width) || 1280)))
  const h = Math.max(90, Math.min(2160, Math.round(Number(height) || 720)))
  const rgba = Buffer.alloc(w * h * 4, 0)
  const hex = String(overlay?.source?.accentColor || '#5b9bff').replace('#', '')
  const pByte = (s, fb) => {
    const v = parseInt(s, 16)
    return Number.isFinite(v) ? Math.max(0, Math.min(255, v)) : fb
  }
  const ar = pByte(hex.slice(0, 2), 91)
  const ag = pByte(hex.slice(2, 4), 155)
  const ab = pByte(hex.slice(4, 6), 255)

  const fillRect = (x0, y0, rw, rh, r, g, b, a) => {
    const sx = Math.max(0, Math.round(x0))
    const sy = Math.max(0, Math.round(y0))
    const ex = Math.min(w, Math.round(x0 + rw))
    const ey = Math.min(h, Math.round(y0 + rh))
    for (let y = sy; y < ey; y++) {
      let off = (y * w + sx) * 4
      for (let x = sx; x < ex; x++) {
        rgba[off] = r
        rgba[off + 1] = g
        rgba[off + 2] = b
        rgba[off + 3] = a
        off += 4
      }
    }
  }

  const tpl = overlay?.source?.template || 'lower_third'
  if (tpl === 'cinematic_bar') {
    const bh = Math.round(h * 0.085)
    fillRect(0, 0, w, bh, 8, 10, 15, 240)
    fillRect(0, h - bh, w, bh, 8, 10, 15, 240)
    fillRect(0, bh - 2, w, 2, ar, ag, ab, 200)
    fillRect(0, h - bh, w, 2, ar, ag, ab, 200)
  } else if (tpl === 'title_card') {
    const bw = Math.round(w * 0.42)
    const bh = Math.round(h * 0.16)
    const bx = Math.round((w - bw) * 0.5)
    const by = Math.round((h - bh) * 0.5)
    fillRect(bx, by, bw, bh, 12, 16, 24, 185)
    fillRect(bx + Math.round(bw * 0.35), by + Math.round(bh * 0.52), Math.round(bw * 0.3), 3, ar, ag, ab, 255)
  } else {
    // lower_third or machine_callout
    const bx = Math.round(w * 0.04)
    const by = Math.round(h * 0.80)
    const bw = Math.round(w * 0.30)
    const bh = Math.round(h * 0.11)
    fillRect(bx, by, 6, bh, ar, ag, ab, 255)
    fillRect(bx + 6, by, bw, bh, 12, 16, 24, 210)
  }
  return encodeRgbaToPng(rgba, w, h)
}

let cachedJsonUiEngineMod = null

async function loadJsonUiEngine() {
  if (cachedJsonUiEngineMod) return cachedJsonUiEngineMod
  const candidates = ['@etrnex-studio/jsonui-engine']
  if (process.env.NEMC_JSONUI_ENGINE_PATH && existsSync(process.env.NEMC_JSONUI_ENGINE_PATH)) {
    candidates.push(pathToFileURL(process.env.NEMC_JSONUI_ENGINE_PATH).href)
  } else if (existsSync('D:/JSONUI-Engine-PKG/dist/index.js')) {
    candidates.push(pathToFileURL('D:/JSONUI-Engine-PKG/dist/index.js').href)
  }
  for (const spec of candidates) {
    try {
      const mod = await import(spec)
      if (mod && typeof mod.createJsonUiEngineHost === 'function') {
        cachedJsonUiEngineMod = mod
        return mod
      }
    } catch {
      // try next candidate
    }
  }
  return null
}

/**
 * Render a JSON UI overlay via `@etrnex-studio/jsonui-engine` into a transparent PNG Buffer.
 * Supports `isolateNodePath` and `scenarios` for exact in-game UI showcase overlays!
 */
export async function renderJsonUiOverlayPng(overlay, defaultWidth = 1280, defaultHeight = 720) {
  const src = overlay?.source || {}
  const mod = await loadJsonUiEngine()
  if (!mod) {
    throw new Error('未找到 @etrnex-studio/jsonui-engine 运行时包')
  }
  const rawInputPath = String(src.jsonUiDir || '').trim()
  if (!rawInputPath) {
    throw new Error('未指定 JSON UI 文件或目录路径')
  }
  const absInput = resolve(rawInputPath)
  if (!existsSync(absInput)) {
    throw new Error(`找不到 JSON UI 路径：${rawInputPath}`)
  }

  let filePath = absInput
  let packRoot = dirname(absInput)
  const st = statSync(absInput)
  if (st.isDirectory()) {
    const baseName = basename(absInput).toLowerCase()
    const uiDir = baseName === 'ui' ? absInput : (existsSync(join(absInput, 'ui')) ? join(absInput, 'ui') : absInput)
    packRoot = baseName === 'ui' ? dirname(absInput) : absInput
    const screenBase = String(src.screenName || 'hud_screen').replace(/\.json$/i, '')
    const candidates = [
      join(uiDir, `${screenBase}.json`),
      join(absInput, `${screenBase}.json`)
    ]
    filePath = candidates.find((c) => existsSync(c)) || ''
    if (!filePath) {
      throw new Error(`在目录 ${absInput} 中未找到 JSON UI 文件 ${screenBase}.json`)
    }
  } else {
    const parentName = basename(dirname(absInput)).toLowerCase()
    packRoot = parentName === 'ui' ? dirname(dirname(absInput)) : dirname(absInput)
  }

  const sourceText = readFileSync(filePath, 'utf8')
  const width = Math.max(128, Math.min(3840, Number(src.width) || defaultWidth))
  const height = Math.max(96, Math.min(2160, Number(src.height) || defaultHeight))
  const scenario =
    (typeof src.scenario === 'string' && src.scenario.trim()) ||
    (Array.isArray(src.scenarios) && typeof src.scenarios[0] === 'string' ? src.scenarios[0] : undefined)

  const host = mod.createJsonUiEngineHost()
  try {
    const result = host.renderScene({
      sourceText,
      filePath,
      packRoot,
      ...(src.screenName ? { ref: src.screenName } : {}),
      width,
      height,
      ...(scenario ? { scenario } : {}),
      ...(src.isolateNodePath ? { isolateNodePath: src.isolateNodePath } : {})
    })
    if (!result || !result.rgba || !result.width || !result.height) {
      throw new Error('JSON UI 引擎未返回有效 RGBA 图像')
    }
    const scale = Number(result.scale) || Number(mod.RENDER_SCALE) || 1
    const expectedPixelBytes = Math.round(result.width * scale) * Math.round(result.height * scale) * 4
    const actualW = result.rgba.byteLength >= expectedPixelBytes ? Math.round(result.width * scale) : result.width
    const actualH = result.rgba.byteLength >= expectedPixelBytes ? Math.round(result.height * scale) : result.height
    return {
      pngBuffer: encodeRgbaToPng(result.rgba, actualW, actualH),
      width: actualW,
      height: actualH
    }
  } finally {
    if (typeof host.dispose === 'function') host.dispose()
  }
}

/**
 * Render a single overlay frame (HTML via Workbench offscreen renderer, JSON-UI, or Image)
 * into a lossless transparent PNG Buffer.
 */
export async function renderStaticOverlayPng({ overlay, width, height, hostApi }) {
  const type = overlay?.type || 'html'
  if (type === 'image') {
    const fp = overlay?.source?.filePath
    if (!fp || !existsSync(fp)) {
      throw new Error(`找不到叠层图片文件：${fp || '(空)'}`)
    }
    return { pngBuffer: readFileSync(fp), width, height, backend: 'image' }
  }

  if (type === 'jsonui') {
    const res = await renderJsonUiOverlayPng(overlay, width, height)
    return { ...res, backend: 'jsonui-engine' }
  }

  // HTML overlay -> prefer Workbench host offscreen Chromium renderer
  const html = buildOverlayTemplateHtml(overlay, width, height)
  if (hostApi?.ui?.renderOffscreenHtml) {
    const res = await hostApi.ui.renderOffscreenHtml({
      html,
      width,
      height,
      transparent: true,
      frameContext: {
        t: overlay.inT,
        localT: (overlay.outT - overlay.inT) * 0.5,
        localProgress: 0.5,
        width,
        height
      }
    })
    if (res && typeof res.pngBase64 === 'string' && res.pngBase64.length > 0) {
      return {
        pngBuffer: Buffer.from(res.pngBase64, 'base64'),
        width: res.width || width,
        height: res.height || height,
        backend: 'workbench-offscreen'
      }
    }
  }

  // Deterministic fallback (zero external dependencies)
  return {
    pngBuffer: renderFallbackGraphicPng(overlay, width, height),
    width,
    height,
    backend: 'fallback-rgba'
  }
}
