/**
 * Unified FFmpeg Post-Capture Compositor & Audio Muxer / Stem Exporter.
 *
 * Responsibilities:
 *  - Clean Plate dual output (`<take>_clean.mp4`) before burning overlays
 *  - Static & dynamic/3D-anchored alpha PNG overlay compositing
 *  - Process-isolated game audio WAV muxing + optional BGM mix
 *  - Four export modes: `muxed` | `multi_track` | `stems` | `both`
 *  - Zero video re-encoding (`-c:v copy`) whenever no overlays need burning
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import {
  buildOverlayTemplateHtml,
  projectWorldToScreen,
  renderStaticOverlayPng
} from './overlay-engine.mjs'
import { evaluateShot } from './spline.mjs'

const execFileAsync = promisify(execFile)

function deriveFfprobePath(ffmpegPath) {
  if (!ffmpegPath) return 'ffprobe'
  return ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1')
}

/** Probe actual video dimensions, duration, fps, and stream presence via ffprobe. */
export async function probeVideoMeta(ffmpegPath, videoPath) {
  const fallback = { width: 1920, height: 1080, durationSec: 0, fps: 60, hasAudio: false }
  if (!videoPath || !existsSync(videoPath)) return fallback
  try {
    const ffprobe = deriveFfprobePath(ffmpegPath)
    const { stdout } = await execFileAsync(
      ffprobe,
      ['-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', videoPath],
      { timeout: 8000, windowsHide: true }
    )
    const info = JSON.parse(stdout || '{}')
    const streams = Array.isArray(info.streams) ? info.streams : []
    const vStream = streams.find((s) => s.codec_type === 'video')
    const aStream = streams.find((s) => s.codec_type === 'audio')
    let fps = 60
    if (vStream?.r_frame_rate && vStream.r_frame_rate.includes('/')) {
      const [num, den] = vStream.r_frame_rate.split('/').map(Number)
      if (num > 0 && den > 0) fps = num / den
    }
    return {
      width: Number(vStream?.width) || 1920,
      height: Number(vStream?.height) || 1080,
      durationSec: Number(info.format?.duration ?? vStream?.duration ?? 0) || 0,
      fps,
      hasAudio: Boolean(aStream)
    }
  } catch {
    return fallback
  }
}

/** Detect peak/mean audio volume via FFmpeg volumedetect filter. */
export async function analyzeAudioVolume(ffmpegPath, mediaPath) {
  if (!mediaPath || !existsSync(mediaPath)) return { ok: false, maxVolumeDb: -96, meanVolumeDb: -96 }
  try {
    const { stderr } = await execFileAsync(
      ffmpegPath || 'ffmpeg',
      ['-hide_banner', '-i', mediaPath, '-af', 'volumedetect', '-f', 'null', '-'],
      { timeout: 15000, windowsHide: true }
    )
    const maxM = /max_volume:\s*([-+]?\d+(?:\.\d+)?)\s*dB/i.exec(stderr || '')
    const meanM = /mean_volume:\s*([-+]?\d+(?:\.\d+)?)\s*dB/i.exec(stderr || '')
    return {
      ok: true,
      maxVolumeDb: maxM ? Number(maxM[1]) : -96,
      meanVolumeDb: meanM ? Number(meanM[1]) : -96
    }
  } catch (err) {
    return { ok: false, maxVolumeDb: -96, meanVolumeDb: -96, error: err instanceof Error ? err.message : String(err) }
  }
}

function isValidWavFile(p) {
  if (!p || !existsSync(p)) return false
  try {
    return statSync(p).size > 44
  } catch {
    return false
  }
}

function stripExt(filePath) {
  return filePath.replace(/\.[^.\\/]+$/, '')
}

function formatOffsetExpr(baseExpr, offsetPx) {
  const n = Math.round(Number(offsetPx) || 0)
  if (n === 0) return baseExpr
  return n > 0 ? `${baseExpr}+${n}` : `${baseExpr}-${Math.abs(n)}`
}

/**
 * Render an animated PNG sequence for dynamic or 3D world-anchored HTML overlays using
 * a reusable Workbench offscreen Chromium session.
 */
async function renderDynamicOverlaySequence({
  overlay,
  seqIndex,
  shot,
  width,
  height,
  fps,
  hostApi,
  workDir,
  isCancelled,
  onLog
}) {
  let sampleFps = Math.min(30, Math.max(10, Math.round(fps / 2)))
  const dur = Math.max(0.1, overlay.outT - overlay.inT)
  if (Math.ceil(dur * sampleFps) > 600) {
    const adjusted = Math.max(2, Math.floor(600 / dur))
    onLog(`[compositor] 动态叠层「${overlay.name}」时长较长 (${dur.toFixed(1)}s)，自动将采样帧率由 ${sampleFps}fps 调整为 ${adjusted}fps 以完整覆盖`)
    sampleFps = adjusted
  }
  const frameCount = Math.max(2, Math.min(600, Math.ceil(dur * sampleFps)))
  const seqDir = join(workDir, `seq_${seqIndex}`)
  mkdirSync(seqDir, { recursive: true })

  const html = buildOverlayTemplateHtml(overlay, width, height)
  if (!hostApi?.ui?.createOffscreenSession || !hostApi?.ui?.renderOffscreenFrame) {
    return null
  }

  const { sessionId } = await hostApi.ui.createOffscreenSession({
    html,
    width,
    height,
    transparent: true
  })

  try {
    for (let i = 0; i < frameCount; i++) {
      if (isCancelled && isCancelled()) {
        return { cancelled: true }
      }
      const localT = i / sampleFps
      const absT = overlay.inT + localT
      const localProgress = Math.max(0, Math.min(1, localT / dur))
      let anchorScreen = null
      if (overlay.anchor?.mode === 'world' && Array.isArray(overlay.anchor.worldPos) && shot) {
        const pose = evaluateShot(shot, absT)
        const proj = projectWorldToScreen(overlay.anchor.worldPos, pose, width, height)
        anchorScreen = {
          visible: proj.visible,
          x: proj.x + Number(overlay.anchor.offsetX || 0),
          y: proj.y + Number(overlay.anchor.offsetY || 0),
          depth: proj.depth
        }
      }
      const frame = await hostApi.ui.renderOffscreenFrame(sessionId, {
        t: absT,
        localT,
        localProgress,
        frameIndex: i,
        fps: sampleFps,
        width,
        height,
        anchorScreen
      })
      if (!frame || typeof frame.pngBase64 !== 'string' || frame.pngBase64.length === 0) {
        throw new Error(`离屏叠层第 ${i + 1} 帧返回空数据`)
      }
      const pngPath = join(seqDir, `f_${String(i + 1).padStart(5, '0')}.png`)
      writeFileSync(pngPath, Buffer.from(frame.pngBase64, 'base64'))
    }
  } finally {
    if (hostApi?.ui?.destroyOffscreenSession) {
      await hostApi.ui.destroyOffscreenSession(sessionId).catch(() => {})
    }
  }

  return {
    pattern: join(seqDir, 'f_%05d.png'),
    fps: sampleFps,
    frameCount
  }
}

/**
 * Run post-capture compositing, Clean Plate preservation, and audio muxing / stem export.
 */
export async function compositeTake({
  ffmpegPath = 'ffmpeg',
  rawVideoPath,
  outputVideoPath,
  stemsDirPath = null,
  exportCleanPlate = true,
  gameAudioWavPath = null,
  bgmPath = '',
  bgmGainDb = -6,
  audioExportMode = 'both',
  overlays = [],
  shot = null,
  fps = 60,
  fallbackDurationSec = 0,
  codec = 'libx264',
  crf = 16,
  bitrateKbps = 24000,
  hostApi = null,
  isCancelled = () => false,
  onLog = () => {}
}) {
  if (!rawVideoPath || !existsSync(rawVideoPath)) {
    return { ok: false, error: `找不到原始录制视频：${rawVideoPath}` }
  }

  const activeOverlays = (Array.isArray(overlays) ? overlays : [])
    .filter((o) => o && o.enabled !== false)
    .sort((a, b) => (a.zIndex ?? 10) - (b.zIndex ?? 10))

  const hasGameAudio = isValidWavFile(gameAudioWavPath)
  const hasBgm = Boolean(bgmPath && existsSync(bgmPath))
  const hasAnyAudio = hasGameAudio || hasBgm
  const baseNoExt = stripExt(outputVideoPath)
  let cleanPlatePath = null
  let stemsDir = null
  let committed = false

  if (activeOverlays.length === 0 && !hasAnyAudio) {
    if (rawVideoPath !== outputVideoPath) {
      copyFileSync(rawVideoPath, outputVideoPath)
    }
    return {
      ok: true,
      outputPath: outputVideoPath,
      cleanPlatePath: null,
      stemsDir: null,
      overlaysApplied: 0,
      hasAudio: false
    }
  }

  const meta = await probeVideoMeta(ffmpegPath, rawVideoPath)
  const width = meta.width || 1920
  const height = meta.height || 1080
  const targetFps = Math.max(15, Math.min(240, Math.round(meta.fps || fps || 60)))
  const effectiveDurationSec =
    meta.durationSec > 0.05
      ? meta.durationSec
      : (Number.isFinite(Number(fallbackDurationSec)) && Number(fallbackDurationSec) > 0.05 ? Number(fallbackDurationSec) : 0)
  const workDir = join(dirname(outputVideoPath), `.cinema_comp_${Date.now()}_${randomUUID().slice(0, 8)}`)
  const tmpOut = `${baseNoExt}.${randomUUID().slice(0, 8)}.compositing.mp4`
  mkdirSync(workDir, { recursive: true })

  try {
    if (isCancelled()) return { ok: false, cancelled: true }

    // 1. Preserve Clean Plate before burning any overlays
    if (activeOverlays.length > 0 && exportCleanPlate) {
      cleanPlatePath = `${baseNoExt}_clean.mp4`
      copyFileSync(rawVideoPath, cleanPlatePath)
      onLog(`[compositor] 已保存无叠层纯净底片 Clean Plate: ${basename(cleanPlatePath)}`)
    }

    // 2. Prepare Separable Stems directory if requested (`stems` or `both`)
    if (hasAnyAudio && (audioExportMode === 'stems' || audioExportMode === 'both')) {
      stemsDir = stemsDirPath || `${baseNoExt}_stems`
      mkdirSync(stemsDir, { recursive: true })
      const videoOnlyPath = join(stemsDir, 'video_only.mp4')
      copyFileSync(rawVideoPath, videoOnlyPath)
      const manifest = {
        schema: 'nemc-cinema-stems/1',
        createdAt: new Date().toISOString(),
        videoOnly: 'video_only.mp4',
        tracks: []
      }
      const safeGainDb = Number.isFinite(Number(bgmGainDb)) ? Number(bgmGainDb) : -6
      if (hasGameAudio) {
        copyFileSync(gameAudioWavPath, join(stemsDir, 'track_game.wav'))
        manifest.tracks.push({ name: 'game', file: 'track_game.wav', format: 'pcm_s16le', gainDb: 0 })
      }
      if (hasBgm) {
        const bgmExt = (/\.[^.\\/]+$/.exec(bgmPath) || ['.wav'])[0]
        const destBgmName = `track_bgm${bgmExt}`
        copyFileSync(bgmPath, join(stemsDir, destBgmName))
        manifest.tracks.push({ name: 'bgm', file: destBgmName, gainDb: safeGainDb })
      }
      writeFileSync(join(stemsDir, 'audio_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
      onLog(`[compositor] 已导出可分离音轨目录: ${basename(stemsDir)} (${manifest.tracks.length} 轨)`)
    }

    // 3. Render overlay assets strictly indexed by loop position (immune to overlay.id injection)
    const renderedOverlays = []
    for (let ovIdx = 0; ovIdx < activeOverlays.length; ovIdx++) {
      if (isCancelled()) return { ok: false, cancelled: true }
      const ov = activeOverlays[ovIdx]
      const wantsDynamic =
        ov.type === 'html' &&
        (ov.dynamic || ov.anchor?.mode === 'world') &&
        Boolean(hostApi?.ui?.createOffscreenSession)
      if (wantsDynamic) {
        const seq = await renderDynamicOverlaySequence({
          overlay: ov,
          seqIndex: ovIdx,
          shot,
          width,
          height,
          fps: meta.fps || fps,
          hostApi,
          workDir,
          isCancelled,
          onLog
        })
        if (seq?.cancelled) return { ok: false, cancelled: true }
        if (seq) {
          renderedOverlays.push({ ov, kind: 'sequence', ...seq })
          continue
        }
      }
      const statRes = await renderStaticOverlayPng({ overlay: ov, width, height, hostApi })
      const pngPath = join(workDir, `ov_${ovIdx}.png`)
      writeFileSync(pngPath, statRes.pngBuffer)
      renderedOverlays.push({
        ov,
        kind: 'static',
        pngPath,
        w: statRes.width || width,
        h: statRes.height || height,
        backend: statRes.backend
      })
    }

    if (isCancelled()) return { ok: false, cancelled: true }

    // 4. Build unified single-pass FFmpeg filter graph (Video Overlays + Audio Muxing)
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', rawVideoPath]
    let nextInputIdx = 1

    const overlayInputs = []
    for (const item of renderedOverlays) {
      if (item.kind === 'sequence') {
        args.push('-framerate', String(item.fps), '-itsoffset', String(item.ov.inT), '-i', item.pattern)
        overlayInputs.push({ ...item, inputIdx: nextInputIdx++ })
      } else {
        args.push('-framerate', String(targetFps), '-loop', '1', '-i', item.pngPath)
        overlayInputs.push({ ...item, inputIdx: nextInputIdx++ })
      }
    }

    let gameAudioIdx = -1
    let bgmAudioIdx = -1
    const muxAudioIntoMaster = hasAnyAudio && audioExportMode !== 'stems'
    if (muxAudioIntoMaster && hasGameAudio) {
      args.push('-i', gameAudioWavPath)
      gameAudioIdx = nextInputIdx++
    }
    if (muxAudioIntoMaster && hasBgm) {
      args.push('-i', bgmPath)
      bgmAudioIdx = nextInputIdx++
    }

    const filterParts = []
    let curVideoLabel = '0:v'
    const needsVideoEncode = overlayInputs.length > 0

    if (needsVideoEncode) {
      for (let i = 0; i < overlayInputs.length; i++) {
        const item = overlayInputs[i]
        const ov = item.ov
        const ovLbl = `ov_${i}`
        const outLbl = `v_${i}`
        const alphaScale = Math.max(0, Math.min(1, Number(ov.opacity ?? 1)))
        const chain = ['format=rgba']
        if (ov.type === 'html') {
          // Ensure full-frame HTML overlays always match exact video pixel dimensions (immune to High-DPI mismatch)
          chain.push(`scale=${width}:${height}`)
        } else if (ov.type === 'jsonui' || ov.type === 'image') {
          const sc = Math.max(0.2, Math.min(3.0, Number(ov.anchor?.scale ?? 1.0)))
          if (Math.abs(sc - 1.0) > 1e-3) {
            chain.push(`scale=iw*${sc.toFixed(3)}:ih*${sc.toFixed(3)}`)
          }
        }
        if (alphaScale < 0.999) {
          chain.push(`colorchannelmixer=aa=${alphaScale.toFixed(3)}`)
        }
        if (item.kind === 'static') {
          const fIn = Math.min(ov.fadeInSec ?? 0.25, Math.max(0, (ov.outT - ov.inT) * 0.4))
          const fOut = Math.min(ov.fadeOutSec ?? 0.25, Math.max(0, (ov.outT - ov.inT) * 0.4))
          if (fIn > 0.01) chain.push(`fade=t=in:st=${ov.inT.toFixed(3)}:d=${fIn.toFixed(3)}:alpha=1`)
          if (fOut > 0.01) chain.push(`fade=t=out:st=${Math.max(ov.inT, ov.outT - fOut).toFixed(3)}:d=${fOut.toFixed(3)}:alpha=1`)
        }
        filterParts.push(`[${item.inputIdx}:v]${chain.join(',')}[${ovLbl}]`)

        let posX = '0'
        let posY = '0'
        if (ov.type === 'jsonui' || ov.type === 'image') {
          const ax = Math.max(0, Math.min(1, Number(ov.anchor?.x ?? 0.5)))
          const ay = Math.max(0, Math.min(1, Number(ov.anchor?.y ?? 0.5)))
          posX = formatOffsetExpr(`(main_w-overlay_w)*${ax.toFixed(3)}`, ov.anchor?.offsetX)
          posY = formatOffsetExpr(`(main_h-overlay_h)*${ay.toFixed(3)}`, ov.anchor?.offsetY)
        }

        const enableExpr = `between(t,${ov.inT.toFixed(3)},${ov.outT.toFixed(3)})`
        // CRITICAL: Only use shortest=1 on infinite looped static PNGs; finite PNG sequences MUST use eof_action=pass!
        const termOpt = item.kind === 'static' ? 'shortest=1' : 'eof_action=pass'
        filterParts.push(
          `[${curVideoLabel}][${ovLbl}]overlay=x='${posX}':y='${posY}':${termOpt}:enable='${enableExpr}'[${outLbl}]`
        )
        curVideoLabel = outLbl
      }
    }

    // Audio filter graph (never truncates video; pads short audio cleanly to video duration)
    const audioMaps = []
    const safeGainDb = Number.isFinite(Number(bgmGainDb)) ? Number(bgmGainDb) : -6
    const padSuffix = effectiveDurationSec > 0.05 ? `,apad=whole_dur=${effectiveDurationSec.toFixed(3)}` : ''
    if (muxAudioIntoMaster) {
      if (audioExportMode === 'multi_track') {
        if (gameAudioIdx >= 0) {
          filterParts.push(`[${gameAudioIdx}:a]aresample=48000${padSuffix}[a_game_mt]`)
          audioMaps.push({ map: '[a_game_mt]', title: 'Game Audio' })
        }
        if (bgmAudioIdx >= 0) {
          filterParts.push(`[${bgmAudioIdx}:a]aresample=48000,volume=${safeGainDb.toFixed(1)}dB${padSuffix}[a_bgm_mt]`)
          audioMaps.push({ map: '[a_bgm_mt]', title: 'BGM' })
        }
      } else {
        if (gameAudioIdx >= 0 && bgmAudioIdx >= 0) {
          filterParts.push(
            `[${gameAudioIdx}:a]aresample=48000${padSuffix}[a_game]`,
            `[${bgmAudioIdx}:a]aresample=48000,volume=${safeGainDb.toFixed(1)}dB${padSuffix}[a_bgm]`,
            `[a_game][a_bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a_mix]`
          )
          audioMaps.push({ map: '[a_mix]', title: 'Master Mix' })
        } else if (gameAudioIdx >= 0) {
          filterParts.push(`[${gameAudioIdx}:a]aresample=48000${padSuffix}[a_game]`)
          audioMaps.push({ map: '[a_game]', title: 'Game Audio' })
        } else if (bgmAudioIdx >= 0) {
          filterParts.push(`[${bgmAudioIdx}:a]aresample=48000,volume=${safeGainDb.toFixed(1)}dB${padSuffix}[a_bgm]`)
          audioMaps.push({ map: '[a_bgm]', title: 'BGM' })
        }
      }
    }

    if (filterParts.length > 0) {
      args.push('-filter_complex', filterParts.join(';'))
    }

    args.push('-map', needsVideoEncode ? `[${curVideoLabel}]` : '0:v')
    for (let i = 0; i < audioMaps.length; i++) {
      args.push('-map', audioMaps[i].map)
    }

    const enc = codec === 'hevc_nvenc' || codec === 'h264_nvenc' ? codec : 'libx264'
    if (needsVideoEncode) {
      args.push('-c:v', enc, '-pix_fmt', 'yuv420p')
      if (enc === 'libx264') {
        args.push('-preset', 'medium', '-crf', String(Math.max(0, Math.min(51, Number(crf ?? 16)))))
      } else {
        args.push('-b:v', `${Math.max(2000, Number(bitrateKbps) || 24000)}k`)
      }
    } else {
      args.push('-c:v', 'copy')
    }

    if (audioMaps.length > 0) {
      args.push('-c:a', 'aac', '-b:a', '320k', '-ar', '48000', '-ac', '2')
      for (let i = 0; i < audioMaps.length; i++) {
        args.push(`-metadata:s:a:${i}`, `title=${audioMaps[i].title}`)
      }
    }

    if (effectiveDurationSec > 0.05) {
      args.push('-t', effectiveDurationSec.toFixed(3))
    } else if (audioMaps.length > 0) {
      args.push('-shortest')
    }

    args.push('-movflags', '+faststart', tmpOut)

    try {
      await execFileAsync(ffmpegPath || 'ffmpeg', args, { timeout: 180000, windowsHide: true })
    } catch (encErr) {
      const errMsg = String(encErr?.stderr || encErr?.message || '')
      const isEncoderErr = /nvenc|cuda|h264_nvenc|hevc_nvenc|Cannot load|InitializeEncoder/i.test(errMsg)
      if (needsVideoEncode && enc !== 'libx264' && isEncoderErr) {
        onLog('[compositor] GPU 叠层编码不可用，自动回退 libx264 软件编码')
        const fbArgs = [...args]
        const idxCv = fbArgs.indexOf('-c:v')
        if (idxCv >= 0) {
          fbArgs[idxCv + 1] = 'libx264'
          const idxBv = fbArgs.indexOf('-b:v')
          if (idxBv >= 0) {
            fbArgs.splice(idxBv, 2, '-preset', 'medium', '-crf', String(Math.max(0, Math.min(51, Number(crf ?? 16)))))
          }
        }
        await execFileAsync(ffmpegPath || 'ffmpeg', fbArgs, { timeout: 180000, windowsHide: true })
      } else {
        throw encErr
      }
    }

    if (isCancelled()) return { ok: false, cancelled: true }
    copyFileSync(tmpOut, outputVideoPath)
    committed = true

    onLog(
      `[compositor] 合成完成: ${basename(outputVideoPath)} (叠层=${renderedOverlays.length}, 音频=${audioMaps.length > 0 ? audioExportMode : 'none'})`
    )
    return {
      ok: true,
      outputPath: outputVideoPath,
      cleanPlatePath,
      stemsDir,
      overlaysApplied: renderedOverlays.length,
      hasAudio: audioMaps.length > 0
    }
  } finally {
    try { rmSync(workDir, { recursive: true, force: true }) } catch { /* ignore */ }
    try { rmSync(tmpOut, { force: true }) } catch { /* ignore */ }
    if (!committed) {
      if (cleanPlatePath) {
        try { rmSync(cleanPlatePath, { force: true }) } catch { /* ignore */ }
      }
      if (stemsDir) {
        try { rmSync(stemsDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
  }
}
