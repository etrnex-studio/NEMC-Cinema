import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { CinemaBridge, unwrapDirectorResult, unwrapToolResult } from '../src/bridge.mjs'
import { CinemaOrchestrator, computeTakeTimeouts } from '../src/orchestrator.mjs'
import {
  applyEasing,
  computeLookAtRot,
  evaluateShot,
  getShotDuration,
  lerpAngleDeg,
  sampleTrajectory
} from '../src/spline.mjs'
import { CinemaStore } from '../src/store.mjs'

test('spline: easing curves & cubicBezier bounds', () => {
  assert.equal(applyEasing(0, 'linear'), 0)
  assert.equal(applyEasing(1, 'linear'), 1)
  assert.equal(applyEasing(0.5, 'smoothstep'), 0.5)
  assert.equal(applyEasing(0.5, 'easeInQuad'), 0.25)
  assert.equal(applyEasing(0.5, 'easeOutQuad'), 0.75)
  assert.equal(applyEasing(0.5, 'easeInOutCubic'), 0.5)
  const bez = applyEasing(0.5, 'cubicBezier(0.25, 0.1, 0.25, 1.0)')
  assert.ok(bez > 0.7 && bez < 0.9, `expected cubicBezier(0.5) ~ 0.8, got ${bez}`)
})

test('spline: shortest-arc yaw wrap across +-180 deg & lookAt angles', () => {
  const mid = lerpAngleDeg(170, -170, 0.5)
  assert.ok(Math.abs(Math.abs(mid) - 180) < 1e-6, `expected +-180, got ${mid}`)

  // Target along +Z (South) -> yaw 0, pitch 0
  const south = computeLookAtRot([0, 64, 0], [0, 64, 10], 0)
  assert.ok(Math.abs(south[0]) < 1e-6)
  assert.ok(Math.abs(south[1]) < 1e-6)

  // Target along +X (East) -> yaw -90
  const east = computeLookAtRot([0, 64, 0], [10, 64, 0], 5)
  assert.ok(Math.abs(east[1] - -90) < 1e-6)
  assert.equal(east[2], 5)
})

test('spline: Catmull-Rom continuity, dwell holding, and sampling', () => {
  const shot = {
    interpolation: 'catmull_rom',
    keyframes: [
      { id: 'k1', t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70, easing: 'linear', dwell: 1.0 },
      { id: 'k2', t: 3, pos: [10, 70, 0], rot: [0, -90, 0], fov: 60, easing: 'smoothstep', dwell: 0 },
      { id: 'k3', t: 6, pos: [10, 75, 10], rot: [10, -180, 0], fov: 50, easing: 'linear', dwell: 0.5 }
    ],
    cues: []
  }

  assert.equal(getShotDuration(shot), 6.5)

  // Inside dwell [0, 1.0] must hold at k1
  const duringDwell = evaluateShot(shot, 0.7)
  assert.deepEqual(duringDwell.pos, [0, 70, 0])
  assert.equal(duringDwell.inDwell, true)

  // Mid-segment should smoothly interpolate between k1 and k2
  const mid = evaluateShot(shot, 2.0)
  assert.ok(mid.pos[0] > 3 && mid.pos[0] < 7, `expected x near 5, got ${mid.pos[0]}`)
  assert.ok(mid.fov > 60 && mid.fov < 70)

  const samples = sampleTrajectory(shot, 30)
  assert.equal(samples.length, 31)
})

test('store: presets, Shot/Keyframe/Cue CRUD, JSON import/export & persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-store-'))
  try {
    const store = new CinemaStore(dir)
    const initial = store.listShots()
    assert.ok(initial.length >= 3, 'should seed built-in preset shots')

    const created = store.createShot({
      name: 'Test Dolly',
      projectId: 'proj_endernet',
      keyframes: [
        { t: 0, pos: [0, 65, 10], rot: [0, 180, 0], fov: 70 },
        { t: 4, pos: [0, 65, 2], rot: [0, 180, 0], fov: 55 }
      ]
    })
    assert.equal(created.duration, 4)

    const { keyframe } = store.upsertKeyframe(created.id, {
      t: 6,
      pos: [4, 68, 0],
      rot: [10, 120, 0],
      fov: 50,
      dwell: 1
    })
    assert.equal(store.getShot(created.id).keyframes.length, 3)
    assert.equal(store.getShot(created.id).duration, 7)

    const { cue } = store.upsertCue(created.id, { t: 1.5, type: 'scene_snapshot', payload: {} })
    assert.equal(store.getShot(created.id).cues.length, 1)

    const exported = store.exportShotJson(created.id)
    const imported = store.importShotJson(exported, 'proj_other')
    assert.equal(imported.length, 1)
    assert.equal(imported[0].projectId, 'proj_other')
    assert.notEqual(imported[0].id, created.id)

    store.deleteKeyframe(created.id, keyframe.id)
    store.deleteCue(created.id, cue.id)
    assert.equal(store.getShot(created.id).keyframes.length, 2)
    assert.equal(store.getShot(created.id).cues.length, 0)

    // Reload from disk verifies persistence
    const reloaded = new CinemaStore(dir)
    assert.ok(reloaded.getShot(created.id))
    assert.ok(reloaded.getShot(imported[0].id))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bridge: live MCDK executeCode text fixture', () => {
  const innerEnvelope = JSON.stringify({
    ok: true,
    data: { pos: [12.5, 72.0, -4.25], rot: [15.0, -90.0, 0.0], fov: 70.0, state: 'completed', t: 2.5 },
    error: null
  })
  const liveOutput = [
    'Code executed successfully on client.',
    'Return type: str',
    `Return repr: '${innerEnvelope}'`,
    `Return value JSON: ${JSON.stringify(innerEnvelope)}`
  ].join('\n')

  const parsed = unwrapDirectorResult({ ok: true, output: liveOutput, durationMs: 12 })
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.data.pos, [12.5, 72.0, -4.25])
  assert.equal(parsed.data.state, 'completed')
  assert.equal(parsed.data.t, 2.5)

  // Live error format
  const failRes = unwrapDirectorResult({
    ok: true,
    output: 'Code execution failed: NameError: name x is not defined',
    durationMs: 4
  })
  assert.equal(failRes.ok, false)
  assert.match(failRes.error, /Code execution failed/)

  // Non-JSON text must NOT silently return ok:true with raw text as data
  const badRes = unwrapDirectorResult({ ok: true, output: 'unexpected raw text', durationMs: 1 })
  assert.equal(badRes.ok, false)
})

test('bridge: live MCDK callTool object & array content fixtures', () => {
  // MCDK v1.6.5 object content form (success)
  const okTool = unwrapToolResult({
    ok: true,
    structured: null,
    output: JSON.stringify({
      isError: false,
      content: { ok: true, backend: 'opengl', resolution: '1920x1080', framesCaptured: 42 }
    })
  })
  assert.equal(okTool.ok, true)
  assert.equal(okTool.backend, 'opengl')
  assert.equal(okTool.framesCaptured, 42)

  // MCDK v1.6.5 object content form (tool returned ok:false inside content)
  const failedInner = unwrapToolResult({
    ok: true,
    structured: null,
    output: JSON.stringify({
      isError: false,
      content: { ok: false, error: 'FFmpeg failed to start' }
    })
  })
  assert.equal(failedInner.ok, false)
  assert.equal(failedInner.error, 'FFmpeg failed to start')

  // MCDK v1.6.5 isError:true
  const isErr = unwrapToolResult({
    ok: true,
    structured: null,
    output: JSON.stringify({
      isError: true,
      content: { ok: true, error: 'pipe disconnected' }
    })
  })
  assert.equal(isErr.ok, false)
  assert.equal(isErr.error, 'pipe disconnected')

  // Standard MCP content array form
  const arrTool = unwrapToolResult({
    ok: true,
    structured: null,
    output: JSON.stringify({
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ ok: true, framesWritten: 60, bytes: 12345 }) }]
    })
  })
  assert.equal(arrTool.ok, true)
  assert.equal(arrTool.framesWritten, 60)
})

test('orchestrator: capture, preview(startT), single take, lockstep framestep & batch render', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-orch-'))
  try {
    const store = new CinemaStore(dir)
    const shotA = store.createShot({
      name: 'Shot A',
      keyframes: [
        { t: 0, pos: [0, 70, 10], rot: [0, 180, 0], fov: 70 },
        { t: 0.2, pos: [0, 70, 5], rot: [0, 180, 0], fov: 65 }
      ]
    })
    const shotB = store.createShot({
      name: 'Shot B',
      keyframes: [
        { t: 0, pos: [5, 70, 5], rot: [0, 90, 0], fov: 70 },
        { t: 0.15, pos: [2, 70, 5], rot: [0, 90, 0], fov: 65 }
      ]
    })

    const calls = []
    let activeCapturePath = null
    let statusPollCount = 0

    const wrapExecOut = (obj) => {
      const env = JSON.stringify(obj)
      return `Code executed successfully on client.\nReturn type: str\nReturn repr: '${env}'\nReturn value JSON: ${JSON.stringify(env)}`
    }
    const wrapToolOut = (contentObj, isError = false) => ({
      ok: true,
      structured: null,
      output: JSON.stringify({ isError, content: contentObj })
    })

    const mockHostApi = {
      context: { dataDir: dir },
      tasks: {
        start: async (spec) => {
          calls.push(['task.start', spec.title])
          return 'task_1'
        },
        progress: async () => {},
        log: async () => {},
        finish: async (id, out) => {
          calls.push(['task.finish', out.status])
        },
        onCancel: () => () => {}
      },
      ui: {
        registerMediaArtifact: async (filePath) => `nw-media://artifact/${Buffer.from(filePath).toString('hex').slice(0, 16)}`
      },
      testing: {
        listInstances: async () => [
          { instanceId: 'inst_1', projectId: 'endernet', state: 'ready', gamePid: 12345 }
        ],
        mcdkBridge: {
          callTool: async (_instId, tool, args) => {
            calls.push(['tool', tool, args])
            if (tool === 'cinema_start_capture') {
              activeCapturePath = args.outputPath
              statusPollCount = 0
              return wrapToolOut({ ok: true, recording: true, outputPath: args.outputPath })
            }
            if (tool === 'cinema_stop_capture') {
              if (activeCapturePath) writeFileSync(activeCapturePath, Buffer.from('FAKE_MP4_BYTES'))
              return wrapToolOut({
                ok: true,
                outputPath: activeCapturePath,
                framesWritten: 18,
                durationSec: 0.3,
                bytes: 14,
                resolution: '1920x1080',
                codec: 'libx264'
              })
            }
            if (tool === 'cinema_status') {
              return wrapToolOut({
                ok: true,
                backend: 'opengl',
                resolution: '1920x1080',
                framesCaptured: 30,
                steppedFrames: 30,
                maxFramesReached: true
              })
            }
            return wrapToolOut({ ok: true })
          },
          executeCode: async (_instId, side, code) => {
            calls.push(['py', side, code])
            if (code.includes('capture_keyframe')) {
              return {
                ok: true,
                output: wrapExecOut({ ok: true, data: { pos: [1, 72, 3], rot: [5, 45, 0], fov: 68 } })
              }
            }
            if (code.includes('get_status')) {
              statusPollCount += 1
              const st = statusPollCount === 1 ? 'playing' : 'completed'
              return {
                ok: true,
                output: wrapExecOut({ ok: true, data: { state: st, t: st === 'completed' ? 0.2 : 0.1 } })
              }
            }
            return { ok: true, output: wrapExecOut({ ok: true, data: {} }) }
          }
        }
      }
    }

    const bridge = new CinemaBridge(mockHostApi)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'ffmpeg mock' })

    const orch = new CinemaOrchestrator({ hostApi: mockHostApi, store, bridge })

    // Capture keyframe (verifies live executeCode parser extracts real [1,72,3] instead of default)
    const capRes = await orch.captureKeyframe('inst_1', shotA.id, 0.5)
    assert.equal(capRes.ok, true)
    assert.deepEqual(capRes.keyframe.pos, [1, 72, 3])
    assert.equal(store.getShot(shotA.id).keyframes.length, 3)

    // Preview shot uses atomic b.preview_shot with startT, leadInSec, deferAnchor
    const prevRes = await orch.previewShot('inst_1', shotA.id, 0.1)
    assert.equal(prevRes.ok, true)
    const playCall = calls.find((c) => c[0] === 'py' && c[2].includes('b.preview_shot('))
    assert.ok(playCall, 'previewShot should invoke atomic b.preview_shot(...)')
    const b64Matches = [...playCall[2].matchAll(/b64decode\('([^']+)'\)/g)]
    assert.ok(b64Matches.length >= 2)
    const decodedPlayOpts = JSON.parse(Buffer.from(b64Matches[1][1], 'base64').toString('utf8'))
    assert.equal(decodedPlayOpts.startT, 0.1)
    assert.equal(decodedPlayOpts.deferAnchor, true)
    assert.equal('startAt' in decodedPlayOpts, false)

    // Lockstep framestep single take (NO per-frame step_frame RPC)
    const fsRes = await orch.startTake({
      instanceId: 'inst_1',
      shotId: shotB.id,
      overrides: { mode: 'framestep', fps: 60, warmupChunks: false }
    })
    assert.equal(fsRes.ok, true)
    assert.ok(fsRes.take.artifactUrl.startsWith('nw-media://'))
    const startCap = calls.find((c) => c[0] === 'tool' && c[1] === 'cinema_start_capture')
    assert.equal(startCap[2].zeroDrop, true, 'cinema_start_capture must request zeroDrop by default')
    assert.ok(calls.some((c) => c[0] === 'tool' && c[1] === 'cinema_framestep_mode' && c[2].enabled === true))
    assert.ok(!calls.some((c) => c[0] === 'py' && c[2].includes('step_frame')), 'framestep must NOT use per-frame step_frame RPC')
    assert.ok(!calls.some((c) => c[0] === 'tool' && c[1] === 'cinema_step_frame'), 'framestep must NOT use per-frame cinema_step_frame RPC')

    // Batch render with scene snapshot/restore
    const batchRes = await orch.startBatch({
      instanceId: 'inst_1',
      shotIds: [shotB.id, shotA.id],
      overrides: { mode: 'framestep', fps: 30, warmupChunks: false }
    })
    assert.equal(batchRes.ok, true)
    assert.equal(batchRes.completedTakes.length, 2)
    assert.ok(calls.some((c) => c[0] === 'py' && c[2].includes('snapshot_scene')))
    assert.ok(calls.some((c) => c[0] === 'py' && c[2].includes('restore_scene')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker entrypoint: activate, onViewAction (iframe RPC & hub), onMcpToolCall, lifecycle hooks', async () => {
  const worker = await import('../src/index.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-worker-'))
  try {
    const stateMap = new Map()
    const postedMsgs = []
    const viewSchemas = new Map()

    const mockApi = {
      context: {
        pluginId: 'nemc-cinema',
        version: '0.2.0',
        dataDir: dir,
        sharedDir: async () => null
      },
      storage: {
        getState: async (k) => stateMap.get(k),
        setState: async (k, v) => stateMap.set(k, v)
      },
      projects: {
        list: async () => [{ id: 'proj_1', name: 'Endernet', kind: 'mod', dir: 'D:\\test' }]
      },
      testing: {
        listInstances: async () => [],
        registerLaunchHook: () => () => {}
      },
      ui: {
        setViewSchema: async (vid, schema) => viewSchemas.set(vid, schema),
        postIframeMessage: async (vid, msg) => postedMsgs.push({ vid, msg }),
        registerMediaArtifact: async (p) => `nw-media://artifact/test_${p.length}`
      },
      tasks: {
        start: async () => 't1',
        progress: async () => {},
        log: async () => {},
        finish: async () => {},
        onCancel: () => () => {}
      }
    }

    await worker.activate(mockApi)
    assert.ok(viewSchemas.has('cinema-hub'))
    assert.equal(viewSchemas.has('cinema-project'), false, 'redundant cinema-project view must be removed')
    assert.ok(postedMsgs.some((m) => m.vid === 'cinema-studio' && m.msg.type === 'cinema:state'))
    assert.equal(postedMsgs.some((m) => m.vid === 'cinema-window'), false, 'redundant cinema-window view must be removed')

    const initRes = await worker.onViewAction({ viewId: 'cinema-studio', action: 'studio:init', payload: {} })
    assert.equal(initRes.type, 'cinema:state')
    assert.ok(initRes.payload.shots.length >= 3)

    const mcpStatus = await worker.onMcpToolCall('get_status', {})
    assert.equal(mcpStatus.ok, true)
    assert.ok(mcpStatus.shotCount >= 3)

    const mcpShots = await worker.onMcpToolCall('list_shots', {})
    assert.equal(mcpShots.ok, true)
    assert.ok(Array.isArray(mcpShots.shots))

    await worker.onBeforeTestLaunch({ projectId: 'proj_1', saveId: 'save_1', isolation: 'isolated' })
    assert.equal(stateMap.get('launchCount'), 1)

    await worker.onInstanceEnded({ instanceId: 'inst_1', exitCode: 0 })
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('presets (4 incl. isometric), Dolly Zoom math, anchoring, lens APIs & UI/MCP audit', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const { buildDollyZoomShot } = await import('../src/store.mjs')

  // 1. UI audit: zero native <select>, zero native checkbox, zero inline <script>, zero on*=
  const html = readFileSync(resolve('ui/index.html'), 'utf8')
  assert.equal(/<select[\s>]/i.test(html), false, 'ui/index.html must not contain native <select>')
  assert.equal(/type=["']checkbox["']/i.test(html), false, 'ui/index.html must not contain native checkbox')
  assert.equal(/<script[^>]*>[^<]+/i.test(html), false, 'ui/index.html must not contain inline <script>')
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'ui/index.html must not contain inline event handlers')

  // 2. Manifest views & MCP tools audit: strictly 2 views (cinema-studio + cinema-hub), 12 Chinese MCP tools
  const manifest = JSON.parse(readFileSync(resolve('plugin.json'), 'utf8'))
  assert.deepEqual(
    manifest.contributes.views.map((v) => v.id),
    ['cinema-studio', 'cinema-hub'],
    'contributes.views must contain only cinema-studio and cinema-hub'
  )
  assert.equal(manifest.activationEvents.includes('onView:cinema-window'), false)
  assert.equal(manifest.activationEvents.includes('onView:cinema-project'), false)
  assert.equal(manifest.contributes.mcpTools.length, 19)
  for (const t of manifest.contributes.mcpTools) {
    assert.ok(/[\u4e00-\u9fa5]/.test(t.title), `MCP tool ${t.name} title must be localized to Chinese`)
    assert.ok(/[\u4e00-\u9fa5]/.test(t.description), `MCP tool ${t.name} description must be localized to Chinese`)
    assert.ok(
      manifest.activationEvents.includes(`onMcpTool:${t.name}`),
      `activationEvents must include onMcpTool:${t.name}`
    )
  }
  const setBackendTool = manifest.contributes.mcpTools.find((t) => t.name === 'set_capture_backend')
  const recordShotTool = manifest.contributes.mcpTools.find((t) => t.name === 'record_shot')
  assert.deepEqual(setBackendTool.inputSchema.properties.backend.enum, ['auto', 'd3d12', 'd3d11', 'opengl'])
  assert.deepEqual(recordShotTool.inputSchema.properties.captureBackend.enum, ['auto', 'd3d12', 'd3d11', 'opengl'])

  // 3. Dolly Zoom math keeps apparent size constant (dist * tan(fov/2) = const)
  const dz = buildDollyZoomShot({ targetPos: [0, -58, 0], startFov: 95, endFov: 35, startDist: 10, duration: 4, samples: 5 })
  assert.equal(dz.keyframes.length, 5)
  const kFirst = dz.keyframes[0]
  const kLast = dz.keyframes[dz.keyframes.length - 1]
  assert.equal(kFirst.fov, 95)
  assert.equal(kLast.fov, 35)
  const d0 = Math.hypot(kFirst.pos[0], kFirst.pos[1] - -58, kFirst.pos[2])
  const d1 = Math.hypot(kLast.pos[0], kLast.pos[1] - -58, kLast.pos[2])
  const s0 = d0 * Math.tan(((kFirst.fov * 0.5) * Math.PI) / 180)
  const s1 = d1 * Math.tan(((kLast.fov * 0.5) * Math.PI) / 180)
  assert.ok(Math.abs(s0 - s1) < 0.05, `expected constant apparent size (${s0} vs ${s1})`)

  // 4. Store presets include isometric blueprint & anchorShotToCenter shifts coordinates to player superflat Y=-58
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r2-'))
  try {
    const store = new CinemaStore(dir)
    const shots = store.listShots()
    assert.ok(shots.some((s) => s.id === 'preset_isometric_blueprint'), 'should include Isometric Blueprint preset')

    const anchored = store.anchorShotToCenter('preset_orbit_showcase', [100, -58, -40])
    assert.ok(anchored)
    assert.deepEqual(anchored.anchoredTo, [100, -58, -40])
    // Look-at center should now sit at [100, -58, -40] instead of Y=68 sky!
    assert.ok(Math.abs(anchored.keyframes[0].lookAt[1] - -58) < 1e-3)
    assert.ok(anchored.keyframes[0].pos[1] < -40, 'camera should be near player Y=-58, not Y=74 sky')

    // 5. Orchestrator passes outputWidth/outputHeight & letterboxAspect & cameraShake
    const capCalls = []
    const pyCalls = []
    const mockHost = {
      context: { dataDir: dir },
      tasks: {
        start: async () => 't_r2',
        progress: async () => {},
        log: async () => {},
        finish: async () => {},
        onCancel: () => () => {}
      },
      ui: { registerMediaArtifact: async () => 'nw-media://artifact/r2' },
      testing: {
        listInstances: async () => [{ instanceId: 'i_r2', state: 'ready', gamePid: 555 }],
        mcdkBridge: {
          callTool: async (_id, tool, args) => {
            capCalls.push([tool, args])
            if (tool === 'cinema_stop_capture') {
              const startArgs = capCalls.find((c) => c[0] === 'cinema_start_capture')?.[1]
              if (startArgs?.outputPath) writeFileSync(startArgs.outputPath, Buffer.from('MP4'))
              return { ok: true, structured: { ok: true, outputPath: startArgs?.outputPath, framesWritten: 10, durationSec: 0.2, bytes: 3 } }
            }
            return { ok: true, structured: { ok: true } }
          },
          executeCode: async (_id, _side, code) => {
            pyCalls.push(code)
            let env
            if (code.includes('warmup_shot')) {
              env = JSON.stringify({ ok: true, data: { state: 'warmup_done', warmup_progress: 1.0 } })
            } else if (code.includes('get_status')) {
              const warmed = pyCalls.some((c) => c.includes('warmup_shot')) && !pyCalls.some((c) => c.includes('b.play('))
              env = warmed
                ? JSON.stringify({ ok: true, data: { state: 'warmup_done', warmup_progress: 1.0 } })
                : JSON.stringify({ ok: true, data: { state: 'completed', t: 0.2 } })
            } else {
              env = JSON.stringify({ ok: true, data: { fov: 50 } })
            }
            return {
              ok: true,
              output: `Code executed successfully on client.\nReturn type: str\nReturn repr: '${env}'\nReturn value JSON: ${JSON.stringify(env)}`
            }
          }
        }
      }
    }
    const bridge = new CinemaBridge(mockHost)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'mock' })
    const orch = new CinemaOrchestrator({ hostApi: mockHost, store, bridge })
    const shot = store.createShot({
      name: 'Widescreen Test',
      keyframes: [
        { t: 0, pos: [0, -56, 8], rot: [0, 180, 0], fov: 50 },
        { t: 0.2, pos: [0, -56, 4], rot: [0, 180, 0], fov: 50 }
      ]
    })
    store.updateSettings({
      resolution: '1920x1080',
      fps: 60,
      codec: 'hevc_nvenc',
      letterboxAspect: 2.39,
      captureBackend: 'd3d11',
      cameraShakeEnabled: true,
      warmupChunks: true,
      warmupDurationSec: 1.5
    })
    // Pass explicit undefined overrides (simulating omitted MCP args) to verify saved settings are NOT clobbered
    const takeRes = await orch.startTake({
      instanceId: 'i_r2',
      shotId: shot.id,
      overrides: {
        mode: undefined,
        fps: undefined,
        codec: undefined,
        resolution: undefined,
        letterboxAspect: undefined,
        captureBackend: undefined,
        warmupChunks: undefined,
        warmupSec: undefined
      }
    })
    assert.equal(takeRes.ok, true)
    const startArgs = capCalls.find((c) => c[0] === 'cinema_start_capture')[1]
    assert.equal(startArgs.outputWidth, 1920)
    assert.equal(startArgs.outputHeight, 1080)
    assert.equal(startArgs.letterboxAspect, 2.39)
    assert.equal(startArgs.captureBackend, 'd3d11')
    // Verify warmup_shot passes None for shot so session loaded by directorLoadShot is NOT wiped
    const warmupCall = pyCalls.find((c) => c.includes('b.warmup_shot('))
    assert.ok(warmupCall, 'warmupChunks=true should trigger warmup_shot before capture')
    assert.ok(warmupCall.includes('b.warmup_shot(None,'), `expected b.warmup_shot(None, ...) to preserve loaded session, got: ${warmupCall}`)
    assert.ok(pyCalls.some((c) => c.includes('b.clear_warmup_areas()')), 'warmup areas must be cleaned up after take')

    await bridge.setNativeCaptureBackend({ instanceId: 'i_r2' }, 'd3d11')
    assert.ok(capCalls.some((c) => c[0] === 'cinema_set_capture_backend' && c[1].backend === 'd3d11'))

    await orch.setFov('i_r2', { fov: 50, duration: 0.3 })
    await orch.setOrthographic('i_r2', { enabled: true, preset: 'isometric', distance: 55 })
    assert.ok(pyCalls.some((c) => c.includes('b.set_fov(50')))
    assert.ok(pyCalls.some((c) => c.includes('b.set_orthographic(True, 55, 30, 45, 35.264')))

    // 6. openInExplorer path boundary guard
    const { openInExplorer } = await import('../src/index.mjs')
    const denied = openInExplorer('C:\\Windows\\System32')
    assert.equal(denied.ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('d3d12 captureBackend, live MCP save_shot/delete_shot broadcast & shots.json mtime hot-reload', async () => {
  const { resolve } = await import('node:path')
  const worker = await import('../src/index.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r4-'))

  // Verify UI exposes RenderDragon (DX12) and d3d12Available badge/tooltip
  const appJs = readFileSync(resolve('ui/app.js'), 'utf8')
  assert.ok(appJs.includes("value: 'd3d12'"), 'ui/app.js must include d3d12 option')
  assert.ok(appJs.includes('RenderDragon (DX12)'), 'ui/app.js must label RenderDragon (DX12)')
  assert.ok(appJs.includes('d3d12Available'), 'ui/app.js must surface d3d12Available in tooltip')

  try {
    // 1. Store d3d12 backend & shots.json mtimeMs hot-reload
    const localStore = new CinemaStore(dir)
    const updatedSettings = localStore.updateSettings({ captureBackend: 'd3d12' })
    assert.equal(updatedSettings.captureBackend, 'd3d12')
    assert.equal(localStore.reloadShotsIfChanged(), false, 'unchanged shots.json should not trigger reload')

    const diskShots = JSON.parse(readFileSync(localStore.shotsPath, 'utf8'))
    diskShots.push({
      id: 'ext_disk_shot',
      name: '磁盘外部注入镜头',
      description: '外部直接写入 shots.json 测试',
      interpolation: 'catmull_rom',
      keyframes: [
        { id: 'kf_ext_1', t: 0, pos: [10, 70, 10], rot: [0, 0, 0], fov: 70 },
        { id: 'kf_ext_2', t: 3, pos: [20, 72, 10], rot: [5, 45, 0], fov: 65 }
      ],
      cues: []
    })
    writeFileSync(localStore.shotsPath, JSON.stringify(diskShots, null, 2), 'utf8')
    const futureTime = new Date(Date.now() + 5000)
    utimesSync(localStore.shotsPath, futureTime, futureTime)
    assert.equal(localStore.reloadShotsIfChanged(), true, 'modified shots.json must trigger reload')
    assert.ok(localStore.getShot('ext_disk_shot'), 'reloaded store must contain externally written shot')

    // 2. Worker live MCP-to-GUI sync: save_shot, delete_shot, d3d12 backend, mutating tools broadcast
    const workerDir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r4-worker-'))
    try {
      const stateMap = new Map()
      const postedMsgs = []
      const viewSchemas = new Map()
      const nativeCalls = []
      const pyCalls = []
      let activeCapPath = null

      const wrapExecOut = (obj) => {
        const env = JSON.stringify(obj)
        return `Code executed successfully on client.\nReturn type: str\nReturn repr: '${env}'\nReturn value JSON: ${JSON.stringify(env)}`
      }
      const wrapToolOut = (contentObj) => ({
        ok: true,
        structured: null,
        output: JSON.stringify({ isError: false, content: contentObj })
      })

      const mockApi = {
        context: {
          pluginId: 'nemc-cinema',
          version: '0.2.0',
          dataDir: workerDir,
          sharedDir: async () => null
        },
        storage: {
          getState: async (k) => stateMap.get(k),
          setState: async (k, v) => stateMap.set(k, v)
        },
        projects: {
          list: async () => [{ id: 'proj_sky', name: 'SKYBLUE_TEST', kind: 'mod', dir: 'D:\\test' }]
        },
        testing: {
          listInstances: async () => [
            { instanceId: 'inst_dx12', projectId: 'proj_sky', state: 'ready', gamePid: 8848 }
          ],
          registerLaunchHook: () => () => {},
          mcdkBridge: {
            callTool: async (_id, tool, args) => {
              nativeCalls.push([tool, args])
              if (tool === 'cinema_status') {
                return wrapToolOut({
                  ok: true,
                  backend: 'd3d12',
                  preferredBackend: 'd3d12',
                  d3d12Available: true,
                  d3d11Available: false,
                  openglAvailable: false,
                  resolution: '2560x1369',
                  pixelFormat: 'R8G8B8A8_UNORM'
                })
              }
              if (tool === 'cinema_start_capture') {
                activeCapPath = args.outputPath
                return wrapToolOut({ ok: true, recording: true, outputPath: args.outputPath })
              }
              if (tool === 'cinema_stop_capture') {
                if (activeCapPath) writeFileSync(activeCapPath, Buffer.from('DX12_MP4'))
                return wrapToolOut({
                  ok: true,
                  outputPath: activeCapPath,
                  framesWritten: 12,
                  durationSec: 0.2,
                  bytes: 8,
                  resolution: '2560x1369',
                  codec: 'hevc_nvenc'
                })
              }
              return wrapToolOut({ ok: true })
            },
            executeCode: async (_id, _side, code) => {
              pyCalls.push(code)
              if (code.includes('capture_keyframe')) {
                return { ok: true, output: wrapExecOut({ ok: true, data: { pos: [5, 70, 5], rot: [0, 90, 0], fov: 65 } }) }
              }
              if (code.includes('get_status')) {
                return { ok: true, output: wrapExecOut({ ok: true, data: { state: 'completed', warmup_progress: 1.0, t: 0.2 } }) }
              }
              return { ok: true, output: wrapExecOut({ ok: true, data: {} }) }
            }
          }
        },
        ui: {
          setViewSchema: async (vid, schema) => viewSchemas.set(vid, schema),
          postIframeMessage: async (vid, msg) => postedMsgs.push({ vid, msg }),
          registerMediaArtifact: async (p) => `nw-media://artifact/r4_${p.length}`
        },
        tasks: {
          start: async () => 't_r4',
          progress: async () => {},
          log: async () => {},
          finish: async () => {},
          onCancel: () => () => {}
        }
      }

      await worker.activate(mockApi)

      // Check DX12 health surfaced via get_status
      const stRes = await worker.onMcpToolCall('get_status', {})
      assert.equal(stRes.health.nativeBackend, 'd3d12')
      assert.equal(stRes.health.d3d12Available, true)
      assert.equal(stRes.health.nativeResolution, '2560x1369')

      // Check set_capture_backend('d3d12') broadcasts state + toast
      postedMsgs.length = 0
      const beRes = await worker.onMcpToolCall('set_capture_backend', { backend: 'd3d12' })
      assert.equal(beRes.ok, true)
      assert.equal(beRes.backend, 'd3d12')
      assert.ok(nativeCalls.some((c) => c[0] === 'cinema_set_capture_backend' && c[1].backend === 'd3d12'))
      assert.ok(postedMsgs.some((m) => m.vid === 'cinema-studio' && m.msg.payload.settings.captureBackend === 'd3d12' && m.msg.payload.toast?.text))

      // Check save_shot creates new shot, pushes to game, and IMMEDIATELY broadcasts to both iframes with selectedShotId + toast
      postedMsgs.length = 0
      pyCalls.length = 0
      const saveRes = await worker.onMcpToolCall('save_shot', {
        id: 'ai_dx12_orbit',
        name: 'AI DX12 史诗环绕',
        description: 'MCP 实时创建',
        projectId: 'proj_sky',
        interpolation: 'catmull_rom',
        keyframes: [
          { t: 0, pos: [0, 72, 16], rot: [10, 180, 0], fov: 65, lookAt: [0, 68, 0] },
          { t: 2, pos: [16, 74, 0], rot: [12, 90, 0], fov: 60, lookAt: [0, 68, 0] }
        ],
        cues: [{ t: 0, type: 'time', payload: { value: 1000 } }]
      })
      assert.equal(saveRes.ok, true)
      assert.equal(saveRes.created, true)
      assert.equal(saveRes.pushedToGame, true)
      assert.equal(saveRes.shot.id, 'ai_dx12_orbit')
      assert.ok(pyCalls.some((c) => c.includes('b.load_shot(')), 'save_shot should push to active game instance')
      for (const vid of ['cinema-studio']) {
        const hit = postedMsgs.find(
          (m) =>
            m.vid === vid &&
            m.msg.type === 'cinema:state' &&
            m.msg.payload.selectedShotId === 'ai_dx12_orbit' &&
            m.msg.payload.shots.some((s) => s.id === 'ai_dx12_orbit') &&
            m.msg.payload.toast?.text === '已从 MCP 实时同步镜头：AI DX12 史诗环绕'
        )
        assert.ok(hit, `save_shot must broadcast updated state + toast to ${vid}`)
      }

      // Check save_shot update preserves description/projectId/cues when omitted
      const updRes = await worker.onMcpToolCall('save_shot', {
        id: 'ai_dx12_orbit',
        name: 'AI DX12 史诗环绕 v2',
        keyframes: [
          { t: 0, pos: [0, 72, 16], rot: [10, 180, 0], fov: 65 },
          { t: 3, pos: [18, 76, 0], rot: [12, 90, 0], fov: 58 }
        ],
        pushToGame: false
      })
      assert.equal(updRes.ok, true)
      assert.equal(updRes.created, false)
      assert.equal(updRes.shot.description, 'MCP 实时创建')
      assert.equal(updRes.shot.projectId, 'proj_sky')
      assert.equal(updRes.shot.cues.length, 1)

      // Check external shots.json edit hot-reloads via studio:refresh & list_shots
      const shotsJsonPath = join(workerDir, 'shots.json')
      const curDisk = JSON.parse(readFileSync(shotsJsonPath, 'utf8'))
      curDisk.push({
        id: 'disk_hot_shot',
        name: '热重载磁盘镜头',
        keyframes: [{ t: 0, pos: [0, 68, 0], rot: [0, 0, 0], fov: 70 }],
        cues: []
      })
      writeFileSync(shotsJsonPath, JSON.stringify(curDisk, null, 2), 'utf8')
      const future2 = new Date(Date.now() + 8000)
      utimesSync(shotsJsonPath, future2, future2)
      const listAfterDisk = await worker.onMcpToolCall('list_shots', {})
      assert.equal(listAfterDisk.reloaded, true)
      assert.ok(listAfterDisk.shots.some((s) => s.id === 'disk_hot_shot'))

      // Check delete_shot protects built-in presets unless force: true
      const presetDelDenied = await worker.onMcpToolCall('delete_shot', { shotId: 'preset_orbit_showcase' })
      assert.equal(presetDelDenied.ok, false)

      // Check delete_shot removes custom shot & broadcasts updated selectedShotId + toast
      postedMsgs.length = 0
      const delRes = await worker.onMcpToolCall('delete_shot', { shotId: 'ai_dx12_orbit' })
      assert.equal(delRes.ok, true)
      assert.equal(delRes.deleted, true)
      assert.notEqual(delRes.selectedShotId, 'ai_dx12_orbit')
      for (const vid of ['cinema-studio']) {
        const hit = postedMsgs.find(
          (m) =>
            m.vid === vid &&
            m.msg.type === 'cinema:state' &&
            !m.msg.payload.shots.some((s) => s.id === 'ai_dx12_orbit') &&
            m.msg.payload.toast?.text?.includes('已从 MCP 删除镜头')
        )
        assert.ok(hit, `delete_shot must broadcast updated state + toast to ${vid}`)
      }

      // Check other mutating MCP tools broadcast toast + state (capture_keyframe, set_camera_lens, preview_shot, stop_recording)
      postedMsgs.length = 0
      const kfRes = await worker.onMcpToolCall('capture_keyframe', { shotId: 'disk_hot_shot', t: 1.5 })
      assert.equal(kfRes.ok, true)
      assert.ok(postedMsgs.some((m) => m.vid === 'cinema-studio' && m.msg.payload.toast?.text?.includes('捕获机位')))

      postedMsgs.length = 0
      const lensRes = await worker.onMcpToolCall('set_camera_lens', { fov: 45, duration: 0.2 })
      assert.equal(lensRes.ok, true)
      assert.ok(postedMsgs.some((m) => m.vid === 'cinema-studio' && m.msg.payload.toast?.text?.includes('45°')))

      postedMsgs.length = 0
      const prevRes = await worker.onMcpToolCall('preview_shot', { shotId: 'disk_hot_shot' })
      assert.equal(prevRes.ok, true)
      assert.ok(postedMsgs.some((m) => m.vid === 'cinema-studio' && m.msg.payload.toast?.text?.includes('实时预览')))

      postedMsgs.length = 0
      const stopRes = await worker.onMcpToolCall('stop_recording', {})
      assert.equal(stopRes.ok, true)
      assert.ok(postedMsgs.some((m) => m.vid === 'cinema-studio' && m.msg.payload.toast?.text?.includes('停止')))

      await worker.deactivate()
    } finally {
      rmSync(workerDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('exact teardown order, maxFrames, watchdogMs, holdOnComplete, frame-0 seek & maxFramesReached early stop', async () => {
  const { resolve } = await import('node:path')

  // 1. UI & MCP schema assertions
  const html = readFileSync(resolve('ui/index.html'), 'utf8')
  const appJs = readFileSync(resolve('ui/app.js'), 'utf8')
  const manifest = JSON.parse(readFileSync(resolve('plugin.json'), 'utf8'))
  assert.ok(html.includes('id="set-exact-frame-stop"'), 'UI must include exactFrameStop toggle switch')
  assert.ok(html.includes('id="select-watchdog-ms"'), 'UI must include watchdogMs NwSelect')
  assert.ok(appJs.includes('1500ms (推荐)') && appJs.includes('3000ms (重光影)') && appJs.includes('5000ms (极限光影)'))
  assert.ok(appJs.includes('120 FPS'), 'FPS NwSelect must offer 120 FPS')
  const recordTool = manifest.contributes.mcpTools.find((t) => t.name === 'record_shot')
  assert.ok(recordTool.inputSchema.properties.exactFrameStop, 'record_shot must expose exactFrameStop')
  assert.ok(recordTool.inputSchema.properties.watchdogMs, 'record_shot must expose watchdogMs')
  assert.ok(/[\u4e00-\u9fa5]/.test(recordTool.inputSchema.properties.exactFrameStop.description))
  assert.ok(/[\u4e00-\u9fa5]/.test(recordTool.inputSchema.properties.watchdogMs.description))

  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r5-'))
  try {
    const store = new CinemaStore(dir)
    const shot = store.createShot({
      name: 'Heavy Shader 120fps',
      keyframes: [
        { t: 0, pos: [0, 70, 12], rot: [0, 180, 0], fov: 65 },
        { t: 2.5, pos: [12, 74, 0], rot: [10, 90, 0], fov: 55 }
      ]
    })

    const timeline = []
    let activeCapPath = null
    let statusPolls = 0
    const logs = []
    const stateEvents = []

    const wrapExecOut = (obj) => {
      const env = JSON.stringify(obj)
      return `Code executed successfully on client.\nReturn type: str\nReturn repr: '${env}'\nReturn value JSON: ${JSON.stringify(env)}`
    }
    const wrapToolOut = (contentObj) => ({
      ok: true,
      structured: null,
      output: JSON.stringify({ isError: false, content: contentObj })
    })

    const mockHost = {
      context: { dataDir: dir },
      tasks: {
        start: async () => 't_r5',
        progress: async () => {},
        log: async (_id, line) => logs.push(line),
        finish: async () => {},
        onCancel: () => () => {}
      },
      ui: { registerMediaArtifact: async () => 'nw-media://artifact/r5' },
      testing: {
        listInstances: async () => [{ instanceId: 'inst_r5', state: 'ready', gamePid: 9999 }],
        mcdkBridge: {
          callTool: async (_id, tool, args) => {
            timeline.push({ kind: 'tool', name: tool, args })
            if (tool === 'cinema_start_capture') {
              activeCapPath = args.outputPath
              statusPolls = 0
              return wrapToolOut({ ok: true, recording: true, outputPath: args.outputPath })
            }
            if (tool === 'cinema_status') {
              statusPolls += 1
              // Simulate native hook hitting exact maxFrames on poll 2 while director is still 'playing'
              const reached = statusPolls >= 2
              return wrapToolOut({
                ok: true,
                backend: 'd3d12',
                framesCaptured: reached ? 300 : 180,
                maxFrames: 300,
                maxFramesReached: reached,
                watchdogTriggers: reached ? 2 : 0
              })
            }
            if (tool === 'cinema_stop_capture') {
              if (activeCapPath) writeFileSync(activeCapPath, Buffer.from('EXACT_120FPS_MP4'))
              return wrapToolOut({
                ok: true,
                outputPath: activeCapPath,
                framesWritten: 300,
                framesDropped: 0,
                watchdogTriggers: 2,
                durationSec: 2.5,
                bytes: 16,
                resolution: '2560x1369',
                codec: 'hevc_nvenc'
              })
            }
            return wrapToolOut({ ok: true })
          },
          executeCode: async (_id, side, code) => {
            timeline.push({ kind: 'py', side, code })
            if (code.includes('get_status')) {
              // Deliberately stay 'playing' so we prove early finish is triggered by maxFramesReached === true
              return { ok: true, output: wrapExecOut({ ok: true, data: { state: 'playing', t: 2.45 } }) }
            }
            return { ok: true, output: wrapExecOut({ ok: true, data: {} }) }
          }
        }
      }
    }

    const bridge = new CinemaBridge(mockHost)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'mock' })
    const orch = new CinemaOrchestrator({
      hostApi: mockHost,
      store,
      bridge,
      onLog: (l) => logs.push(l),
      onStateChange: (extra) => stateEvents.push(extra)
    })

    // 2. Run 120fps lockstep take with warmupChunks=false, exactFrameStop=true, watchdogMs=3000
    const res = await orch.startTake({
      instanceId: 'inst_r5',
      shotId: shot.id,
      overrides: {
        mode: 'framestep',
        fps: 120,
        warmupChunks: false,
        exactFrameStop: true,
        watchdogMs: 3000
      }
    })
    assert.equal(res.ok, true)
    assert.equal(res.take.framesWritten, 300)
    assert.equal(res.take.maxFrames, 300)
    assert.equal(res.take.watchdogTriggers, 2)
    assert.ok(logs.some((l) => l.includes('看门狗') && l.includes('2')), 'watchdogTriggers > 0 must be logged')
    assert.ok(
      stateEvents.some((e) => e?.toast?.tone === 'warning' && e.toast.text.includes('2')),
      'watchdogTriggers > 0 must surface warning toast'
    )

    // Verify frame-0 seek with applyVisuals=True happens BEFORE cinema_start_capture when warmupChunks=false
    const seekIdx = timeline.findIndex((e) => e.kind === 'py' && e.code.includes('b.seek(0, True, True)'))
    const startCapIdx = timeline.findIndex((e) => e.kind === 'tool' && e.name === 'cinema_start_capture')
    assert.ok(seekIdx >= 0 && seekIdx < startCapIdx, 'directorSeek(0, true, true) must happen before cinema_start_capture when warmup is off')

    // Verify watchdogMs passed to BOTH cinema_framestep_mode and cinema_start_capture, and maxFrames === 300
    const fsEnable = timeline.find((e) => e.kind === 'tool' && e.name === 'cinema_framestep_mode' && e.args.enabled === true)
    assert.equal(fsEnable.args.fps, 120)
    assert.equal(fsEnable.args.watchdogMs, 3000)

    const startCap = timeline[startCapIdx]
    assert.equal(startCap.args.maxFrames, 300)
    assert.equal(startCap.args.watchdogMs, 3000)

    // Verify holdOnComplete: true passed to b.play(...)
    const playEntry = timeline.find((e) => e.kind === 'py' && e.code.includes('b.play('))
    assert.ok(playEntry)
    const b64 = /b64decode\('([^']+)'\)/.exec(playEntry.code)[1]
    const playOpts = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))
    assert.equal(playOpts.holdOnComplete, true, 'directorPlay during recording must set holdOnComplete: true')

    // CRITICAL: Verify teardown call order: cinema_stop_capture BEFORE framestep_mode(false) AND BEFORE b.stop(True)
    const stopCapIdx = timeline.findIndex((e) => e.kind === 'tool' && e.name === 'cinema_stop_capture')
    const fsDisableIdx = timeline.findIndex((e) => e.kind === 'tool' && e.name === 'cinema_framestep_mode' && e.args.enabled === false)
    const dirStopIdx = timeline.findIndex((e) => e.kind === 'py' && e.code.includes('b.stop(True)'))
    assert.ok(stopCapIdx > startCapIdx, 'cinema_stop_capture must be called')
    assert.ok(fsDisableIdx > stopCapIdx, `cinema_framestep_mode(false) [${fsDisableIdx}] must happen AFTER cinema_stop_capture [${stopCapIdx}]`)
    assert.ok(dirStopIdx > stopCapIdx, `directorStop(true) [${dirStopIdx}] must happen AFTER cinema_stop_capture [${stopCapIdx}]`)
    assert.ok(dirStopIdx > fsDisableIdx, `directorStop(true) [${dirStopIdx}] must happen AFTER cinema_framestep_mode(false) [${fsDisableIdx}]`)

    // 3. Verify stopActive() ALSO calls cinema_stop_capture BEFORE framestep_mode(false) and BEFORE b.stop(True)
    timeline.length = 0
    await orch.stopActive('inst_r5')
    const saStopCap = timeline.findIndex((e) => e.kind === 'tool' && e.name === 'cinema_stop_capture')
    const saFsOff = timeline.findIndex((e) => e.kind === 'tool' && e.name === 'cinema_framestep_mode' && e.args.enabled === false)
    const saDirStop = timeline.findIndex((e) => e.kind === 'py' && e.code.includes('b.stop(True)'))
    const saClearWarmup = timeline.findIndex((e) => e.kind === 'py' && e.code.includes('b.clear_warmup_areas()'))
    assert.ok(saStopCap >= 0 && saStopCap < saFsOff && saFsOff < saDirStop && saDirStop < saClearWarmup)

    // 4. Verify exactFrameStop: false sends maxFrames === 0
    timeline.length = 0
    statusPolls = 1 // finish cleanly on next poll
    const unlimitedRes = await orch.startTake({
      instanceId: 'inst_r5',
      shotId: shot.id,
      overrides: {
        mode: 'realtime',
        fps: 60,
        warmupChunks: false,
        exactFrameStop: false
      }
    })
    assert.equal(unlimitedRes.ok, true)
    const startCapUnlimited = timeline.find((e) => e.kind === 'tool' && e.name === 'cinema_start_capture')
    assert.equal(startCapUnlimited.args.maxFrames, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('lockstep timeout scaling, premature directorCompleted guard, settings persistence on record, concise fail detail & optionsTxt', async () => {
  const { resolve } = await import('node:path')
  const worker = await import('../src/index.mjs')

  // 1. Photography launch preset optionsTxt & UI auto-persistence audit
  const manifest = JSON.parse(readFileSync(resolve('plugin.json'), 'utf8'))
  assert.equal(manifest.contributes.mcdk.optionsTxt.gfx_vsync, 0, 'optionsTxt must disable gfx_vsync')
  assert.equal(manifest.contributes.mcdk.optionsTxt.gfx_max_framerate, 0, 'optionsTxt must uncap gfx_max_framerate')

  const appJs = readFileSync(resolve('ui/app.js'), 'utf8')
  assert.ok(appJs.includes('function collectSettingsForm()'), 'ui/app.js must define collectSettingsForm')
  assert.ok(appJs.includes('function persistSettingsPatch('), 'ui/app.js must define persistSettingsPatch')
  assert.ok(appJs.includes('function setInputValueSafe('), 'ui/app.js must protect focused inputs')
  assert.ok(appJs.includes('LONG_RPC_ACTIONS'), 'ui/app.js must exempt long recording RPCs from 30s timeout')

  // 2. Lockstep timeout scaling covers heavy low-FPS 120fps takes (14.8s @ 120fps = 1776 frames)
  const t120Long = computeTakeTimeouts({ duration: 14.8, fps: 120, mode: 'framestep' })
  assert.equal(t120Long.totalFrames, 1776)
  assert.ok(t120Long.expectedWallSec >= 500, `expected >= 500s, got ${t120Long.expectedWallSec}`)
  assert.ok(t120Long.hardMaxWallSec >= 3552, `expected >= 3552s, got ${t120Long.hardMaxWallSec}`)
  const t120Short = computeTakeTimeouts({ duration: 5.0, fps: 120, mode: 'framestep' })
  assert.ok(t120Short.expectedWallSec >= 300)

  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r6-'))
  try {
    // 3. Premature directorCompleted must NOT abort framestep+maxFrames early while framesCap keeps rising
    const store = new CinemaStore(dir)
    const shot = store.createShot({
      name: 'No Halfway Stop',
      keyframes: [
        { t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70 },
        { t: 0.5, pos: [10, 70, 0], rot: [0, 90, 0], fov: 60 }
      ]
    })
    let activeCapPath = null
    let pollIdx = 0
    const finishedTasks = []
    const logs = []

    const wrapExecOut = (obj) => {
      const env = JSON.stringify(obj)
      return `Code executed successfully on client.\nReturn type: str\nReturn repr: '${env}'\nReturn value JSON: ${JSON.stringify(env)}`
    }
    const wrapToolOut = (contentObj) => ({
      ok: true,
      structured: null,
      output: JSON.stringify({ isError: false, content: contentObj })
    })

    const mockHost = {
      context: { dataDir: dir },
      tasks: {
        start: async () => 't_r6',
        progress: async () => {},
        log: async (_id, l) => logs.push(l),
        finish: async (id, out) => finishedTasks.push({ id, ...out }),
        onCancel: () => () => {}
      },
      ui: { registerMediaArtifact: async () => 'nw-media://artifact/r6' },
      testing: {
        listInstances: async () => [{ instanceId: 'inst_r6', state: 'ready', gamePid: 7777 }],
        mcdkBridge: {
          callTool: async (_id, tool, args) => {
            if (tool === 'cinema_start_capture') {
              activeCapPath = args.outputPath
              pollIdx = 0
              return wrapToolOut({ ok: true, recording: true, outputPath: args.outputPath })
            }
            if (tool === 'cinema_status') {
              pollIdx += 1
              // Advance 10 -> 20 -> 30 frames across 3 polls while director already claims 'completed' on poll 1
              const cap = Math.min(30, pollIdx * 10)
              return wrapToolOut({
                ok: true,
                backend: 'd3d12',
                framesCaptured: cap,
                maxFrames: 30,
                maxFramesReached: cap >= 30
              })
            }
            if (tool === 'cinema_stop_capture') {
              if (activeCapPath) writeFileSync(activeCapPath, Buffer.from('FULL_30_FRAMES'))
              return wrapToolOut({
                ok: true,
                outputPath: activeCapPath,
                framesWritten: 30,
                framesDropped: 0,
                durationSec: 0.5,
                bytes: 14,
                resolution: '1920x1080',
                codec: 'hevc_nvenc'
              })
            }
            return wrapToolOut({ ok: true })
          },
          executeCode: async (_id, _side, code) => {
            if (code.includes('get_status')) {
              // Prematurely reports 'completed' on very first poll!
              return { ok: true, output: wrapExecOut({ ok: true, data: { state: 'completed', t: 0.5 } }) }
            }
            return { ok: true, output: wrapExecOut({ ok: true, data: {} }) }
          }
        }
      }
    }

    const bridge = new CinemaBridge(mockHost)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'mock' })
    const orch = new CinemaOrchestrator({ hostApi: mockHost, store, bridge, onLog: (l) => logs.push(l) })
    const res = await orch.startTake({
      instanceId: 'inst_r6',
      shotId: shot.id,
      overrides: { mode: 'framestep', fps: 60, warmupChunks: false, exactFrameStop: true }
    })
    assert.equal(res.ok, true)
    assert.equal(pollIdx, 3, 'must wait for all 3 polls until maxFrames (30) reached despite early directorCompleted')
    assert.equal(res.take.framesWritten, 30)

    // 4. Concise tasks.finish failure detail (<= 100 chars, no newlines)
    const hugeErr = 'FFmpeg encoder crashed:\n' + 'C:\\very\\long\\path\\to\\output\\take_file.mp4 '.repeat(6)
    mockHost.testing.listInstances = async () => [{ instanceId: 'inst_r6', state: 'ready', gamePid: null }]
    mockHost.testing.mcdkBridge.callTool = async (_id, tool) => {
      if (tool === 'cinema_start_capture') return wrapToolOut({ ok: false, error: hugeErr })
      return wrapToolOut({ ok: true })
    }
    finishedTasks.length = 0
    const failRes = await orch.startTake({
      instanceId: 'inst_r6',
      shotId: shot.id,
      overrides: { mode: 'framestep', fps: 60, warmupChunks: false }
    })
    assert.equal(failRes.ok, false)
    assert.equal(finishedTasks.length, 1)
    assert.equal(finishedTasks[0].status, 'failed')
    assert.ok(finishedTasks[0].detail.length <= 100, `expected detail <= 100 chars, got ${finishedTasks[0].detail.length}`)
    assert.equal(/[\r\n]/.test(finishedTasks[0].detail), false, 'failed task detail must not contain newlines')
    assert.ok(logs.some((l) => l.includes('C:\\very\\long\\path')), 'full error must remain in plugin logs')

    // 5. Worker settings:update (_silent) & recording:startTake persist overrides so cinema:state never resets UI settings
    const workerDir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r6-worker-'))
    try {
      const postedMsgs = []
      const stateMap = new Map()
      const mockApi = {
        context: { pluginId: 'nemc-cinema', version: '0.2.0', dataDir: workerDir, sharedDir: async () => null },
        storage: { getState: async (k) => stateMap.get(k), setState: async (k, v) => stateMap.set(k, v) },
        projects: { list: async () => [] },
        testing: { listInstances: async () => [], registerLaunchHook: () => () => {} },
        ui: {
          setViewSchema: async () => {},
          postIframeMessage: async (vid, msg) => postedMsgs.push({ vid, msg }),
          registerMediaArtifact: async (p) => `nw-media://artifact/${p.length}`
        },
        tasks: { start: async () => 't_w', progress: async () => {}, log: async () => {}, finish: async () => {}, onCancel: () => () => {} }
      }
      await worker.activate(mockApi)

      postedMsgs.length = 0
      const silentRes = await worker.onViewAction({
        viewId: 'cinema-studio',
        action: 'settings:update',
        payload: { fps: 120, codec: 'libx264', watchdogMs: 3000, _silent: true }
      })
      assert.equal(silentRes.payload.settings.fps, 120)
      assert.equal(silentRes.payload.settings.codec, 'libx264')
      assert.equal(silentRes.payload.settings.watchdogMs, 3000)
      assert.equal(silentRes.payload.toast, null, '_silent settings:update must not spam toast')
      assert.equal('_silent' in silentRes.payload.settings, false, '_silent flag must not be persisted')

      // Trigger recording:startTake with new unsaved UI overrides (no instance running -> returns error, but overrides MUST persist!)
      await worker.onViewAction({
        viewId: 'cinema-studio',
        action: 'recording:startTake',
        payload: {
          overrides: { mode: 'framestep', resolution: '1920x1080', letterboxAspect: 2.39, hideHud: false }
        }
      })
      const afterState = await worker.onViewAction({ viewId: 'cinema-studio', action: 'studio:refresh', payload: {} })
      assert.equal(afterState.payload.settings.mode, 'framestep')
      assert.equal(afterState.payload.settings.resolution, '1920x1080')
      assert.equal(afterState.payload.settings.letterboxAspect, 2.39)
      assert.equal(afterState.payload.settings.hideHud, false)
      assert.equal(afterState.payload.settings.fps, 120)

      await worker.deactivate()
    } finally {
      rmSync(workerDir, { recursive: true, force: true })
    }

    // 6. directorRunCue routes both camera_fx & fov to client, time/weather to server
    const cueSides = []
    const cueBridge = new CinemaBridge({
      testing: {
        mcdkBridge: {
          executeCode: async (_id, side) => {
            cueSides.push(side)
            return { ok: true, output: wrapExecOut({ ok: true, data: {} }) }
          }
        }
      }
    })
    await cueBridge.directorRunCue('i1', { type: 'fov', t: 0, payload: { fov: 50 } })
    await cueBridge.directorRunCue('i1', { type: 'camera_fx', t: 0, payload: { vignette: 0.2 } })
    await cueBridge.directorRunCue('i1', { type: 'time', t: 0, payload: { value: 6000 } })
    assert.deepEqual(cueSides, ['client', 'client', 'server'], 'fov and camera_fx cues must route to client')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('zero-interrupt lockstep polling (0 directorGetStatus), nvenc_zerocopy pipeline, fastStop & per-frame telemetry', async () => {
  const { resolve } = await import('node:path')
  const worker = await import('../src/index.mjs')

  // 1. UI & MCP schema audit
  const html = readFileSync(resolve('ui/index.html'), 'utf8')
  const appJs = readFileSync(resolve('ui/app.js'), 'utf8')
  const manifest = JSON.parse(readFileSync(resolve('plugin.json'), 'utf8'))
  assert.ok(html.includes('id="select-capture-pipeline"'), 'UI must include select-capture-pipeline')
  assert.ok(html.includes('id="set-fast-stop"'), 'UI must include set-fast-stop toggle switch')
  assert.equal(/<select[\s>]/i.test(html), false, 'zero native <select>')
  assert.equal(/type=["']checkbox["']/i.test(html), false, 'zero native checkbox')
  assert.ok(appJs.includes('标准管道（全显卡兼容）'))
  assert.ok(appJs.includes('显存零拷贝直编（NVENC 极速）'))
  assert.ok(appJs.includes("'set-fast-stop': 'fastStop'"))
  assert.ok(appJs.includes('avgFrameGapMs') && appJs.includes('zeroCopyAvailable'))

  const recordTool = manifest.contributes.mcpTools.find((t) => t.name === 'record_shot')
  assert.deepEqual(recordTool.inputSchema.properties.capturePipeline.enum, ['pipe', 'nvenc_zerocopy', 'auto'])
  assert.equal(recordTool.inputSchema.properties.fastStop.type, 'boolean')
  assert.ok(/[\u4e00-\u9fa5]/.test(recordTool.inputSchema.properties.capturePipeline.description))
  assert.ok(/[\u4e00-\u9fa5]/.test(recordTool.inputSchema.properties.fastStop.description))

  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r8-'))
  try {
    // 2. Store defaults & persistence
    const store = new CinemaStore(dir)
    assert.equal(store.getSettings().capturePipeline, 'pipe', 'default capturePipeline must be pipe')
    assert.equal(store.getSettings().fastStop, true, 'default fastStop must be true')
    const upd = store.updateSettings({ capturePipeline: 'nvenc_zerocopy', fastStop: false })
    assert.equal(upd.capturePipeline, 'nvenc_zerocopy')
    assert.equal(upd.fastStop, false)

    const shot = store.createShot({
      name: 'ZeroCopy 120fps',
      keyframes: [
        { t: 0, pos: [0, 70, 10], rot: [0, 180, 0], fov: 65 },
        { t: 0.5, pos: [10, 70, 0], rot: [0, 90, 0], fov: 60 }
      ]
    })

    // 3. Zero-interrupt lockstep polling: ZERO directorGetStatus (executeCode get_status) calls during framestep+maxFrames>0!
    const startCapCalls = []
    let directorStatusCallsDuringPoll = 0
    let insidePoll = false
    let nativePolls = 0
    let activeCapPath = null
    const stateEvents = []
    const logs = []

    const wrapExecOut = (obj) => {
      const env = JSON.stringify(obj)
      return `Code executed successfully on client.\nReturn type: str\nReturn repr: '${env}'\nReturn value JSON: ${JSON.stringify(env)}`
    }
    const wrapToolOut = (contentObj) => ({
      ok: true,
      structured: null,
      output: JSON.stringify({ isError: false, content: contentObj })
    })

    const mockHost = {
      context: { dataDir: dir },
      tasks: {
        start: async () => 't_r8',
        progress: async () => {},
        log: async (_id, l) => logs.push(l),
        finish: async () => {},
        onCancel: () => () => {}
      },
      ui: { registerMediaArtifact: async () => 'nw-media://artifact/r8' },
      testing: {
        listInstances: async () => [{ instanceId: 'inst_r8', state: 'ready', gamePid: null }],
        mcdkBridge: {
          callTool: async (_id, tool, args) => {
            if (tool === 'cinema_start_capture') {
              startCapCalls.push(args)
              activeCapPath = args.outputPath
              nativePolls = 0
              return wrapToolOut({
                ok: true,
                recording: true,
                outputPath: args.outputPath,
                activePipeline: args.capturePipeline === 'nvenc_zerocopy' ? 'nvenc_zerocopy' : 'pipe'
              })
            }
            if (tool === 'cinema_status') {
              nativePolls += 1
              const reached = nativePolls >= 2
              return wrapToolOut({
                ok: true,
                backend: 'd3d12',
                activePipeline: 'nvenc_zerocopy',
                zeroCopyAvailable: true,
                framesCaptured: reached ? 60 : 30,
                maxFrames: 60,
                maxFramesReached: reached,
                avgFrameGapMs: 4.12,
                avgPresentMs: 0.31,
                avgReadbackWaitMs: 0.0,
                avgEncodeWaitMs: 0.25
              })
            }
            if (tool === 'cinema_stop_capture') {
              insidePoll = false
              if (activeCapPath) writeFileSync(activeCapPath, Buffer.from('ZC_NVENC_MP4'))
              return wrapToolOut({
                ok: true,
                outputPath: activeCapPath,
                framesWritten: 60,
                framesDropped: 0,
                durationSec: 0.5,
                bytes: 12,
                resolution: '1920x1080',
                codec: 'hevc_nvenc',
                activePipeline: 'nvenc_zerocopy',
                fallbackReason: '',
                avgFrameGapMs: 4.08,
                avgPresentMs: 0.29,
                avgReadbackWaitMs: 0.0,
                avgEncodeWaitMs: 0.22
              })
            }
            return wrapToolOut({ ok: true })
          },
          executeCode: async (_id, _side, code) => {
            if (code.includes('b.play(')) insidePoll = true
            if (insidePoll && code.includes('get_status')) {
              directorStatusCallsDuringPoll += 1
            }
            return { ok: true, output: wrapExecOut({ ok: true, data: { state: 'completed', t: 0.5 } }) }
          }
        }
      }
    }

    const bridge = new CinemaBridge(mockHost)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'mock' })
    const orch = new CinemaOrchestrator({
      hostApi: mockHost,
      store,
      bridge,
      onLog: (l) => logs.push(l),
      onStateChange: (e) => stateEvents.push(e)
    })

    const res = await orch.startTake({
      instanceId: 'inst_r8',
      shotId: shot.id,
      overrides: {
        mode: 'framestep',
        fps: 120,
        warmupChunks: false,
        exactFrameStop: true,
        capturePipeline: 'nvenc_zerocopy',
        fastStop: true,
        recordAudio: false
      }
    })
    assert.equal(res.ok, true)
    assert.equal(directorStatusCallsDuringPoll, 0, 'framestep + maxFrames > 0 MUST execute ZERO directorGetStatus calls in poll loop')
    assert.equal(startCapCalls[0].capturePipeline, 'nvenc_zerocopy')
    assert.equal(startCapCalls[0].fastStop, true)
    assert.equal(res.take.activePipeline, 'nvenc_zerocopy')
    assert.equal(res.take.telemetry.avgFrameGapMs, 4.08)
    assert.equal(res.take.telemetry.avgPresentMs, 0.29)
    assert.equal(res.take.telemetry.avgEncodeWaitMs, 0.22)
    assert.ok(stateEvents.some((e) => e?.toast?.text?.includes('NVENC 零拷贝')))
    assert.ok(logs.some((l) => l.includes('gap=4.08ms')))

    // 4. Worker health exposes zeroCopyAvailable + activePipeline + telemetry, and settings:update persists capturePipeline/fastStop
    const workerDir = mkdtempSync(join(tmpdir(), 'nemc-cinema-r8-worker-'))
    try {
      const stateMap = new Map()
      const mockApi = {
        context: { pluginId: 'nemc-cinema', version: '0.2.0', dataDir: workerDir, sharedDir: async () => null },
        storage: { getState: async (k) => stateMap.get(k), setState: async (k, v) => stateMap.set(k, v) },
        projects: { list: async () => [] },
        testing: {
          listInstances: async () => [{ instanceId: 'inst_zc', state: 'ready', gamePid: null }],
          registerLaunchHook: () => () => {},
          mcdkBridge: {
            callTool: async (_id, tool) => {
              if (tool === 'cinema_status') {
                return wrapToolOut({
                  ok: true,
                  backend: 'd3d12',
                  d3d12Available: true,
                  activePipeline: 'nvenc_zerocopy',
                  zeroCopyAvailable: true,
                  fallbackReason: '',
                  avgFrameGapMs: 4.5,
                  avgPresentMs: 0.3,
                  avgReadbackWaitMs: 0.0,
                  avgEncodeWaitMs: 0.2,
                  resolution: '1920x1080'
                })
              }
              return wrapToolOut({ ok: true })
            },
            executeCode: async () => ({ ok: true, output: wrapExecOut({ ok: true, data: {} }) })
          }
        },
        ui: {
          setViewSchema: async () => {},
          postIframeMessage: async () => {},
          registerMediaArtifact: async (p) => `nw-media://artifact/${p.length}`
        },
        tasks: { start: async () => 't_w8', progress: async () => {}, log: async () => {}, finish: async () => {}, onCancel: () => () => {} }
      }

      await worker.activate(mockApi)
      const st = await worker.onMcpToolCall('get_status', {})
      assert.equal(st.health.zeroCopyAvailable, true)
      assert.equal(st.health.activePipeline, 'nvenc_zerocopy')
      assert.equal(st.health.avgFrameGapMs, 4.5)

      const sUpd = await worker.onViewAction({
        viewId: 'cinema-studio',
        action: 'settings:update',
        payload: { capturePipeline: 'nvenc_zerocopy', fastStop: false, _silent: true }
      })
      assert.equal(sUpd.payload.settings.capturePipeline, 'nvenc_zerocopy')
      assert.equal(sUpd.payload.settings.fastStop, false)

      await worker.deactivate()
    } finally {
      rmSync(workerDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.0 M1+M2: 28 Penner easings, constantSpeed, groups, Orbit Helix, retiming, sidecar & MCP tools', async () => {
  const { existsSync } = await import('node:fs')
  const {
    CANONICAL_EASINGS,
    normalizeEasingName,
    scaleShotDuration,
    equalizeShotTiming,
    reverseShotKeyframes,
    sampleTrajectoryWithVelocity
  } = await import('../src/spline.mjs')
  const { buildOrbitHelixShot } = await import('../src/store.mjs')
  const worker = await import('../src/index.mjs')

  // 1. All 28 canonical Penner easings + CSS aliases + graceful fallback + cubicBezier(x2=0/y2=0) zero-preservation
  assert.equal(CANONICAL_EASINGS.length, 28)
  for (const name of CANONICAL_EASINGS) {
    assert.equal(normalizeEasingName(name), name)
    const v0 = applyEasing(0, name)
    const v1 = applyEasing(1, name)
    assert.ok(Math.abs(v0 - 0) < 1e-6, `${name}(0) expected 0, got ${v0}`)
    assert.ok(Math.abs(v1 - 1) < 1e-6, `${name}(1) expected 1, got ${v1}`)
    const vMid = applyEasing(0.5, name)
    assert.ok(Number.isFinite(vMid), `${name}(0.5) must be finite`)
  }
  assert.equal(normalizeEasingName('ease-out'), 'easeOutCubic')
  assert.equal(normalizeEasingName('ease_in_out_cubic'), 'easeInOutCubic')
  assert.equal(normalizeEasingName('hold'), 'step')
  assert.equal(normalizeEasingName('nonexistentCurveXYZ'), 'smoothstep')
  // Regression for Review #5: y2=0 must NOT become y2=1
  const flatEnd = applyEasing(0.5, 'cubicBezier(0.11, 0, 0.5, 0)')
  assert.ok(flatEnd < 0.35, `cubicBezier(..., 0) corrupted y2=0 to 1, got ${flatEnd}`)
  assert.equal(normalizeEasingName({ type: 'cubicBezier', points: [0.11, 0, 0.5, 0] }), 'cubicBezier(0.11,0,0.5,0)')

  // 2. constantSpeed arc-length LUT keeps motion speed uniform along sharply bent Catmull-Rom curve
  const curvedShot = {
    interpolation: 'catmull_rom',
    constantSpeed: true,
    keyframes: [
      { id: 'k1', t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70, easing: 'linear', dwell: 0 },
      { id: 'k2', t: 2, pos: [1, 70, 0], rot: [0, 0, 0], fov: 70, easing: 'linear', dwell: 0 },
      { id: 'k3', t: 4, pos: [21, 70, 18], rot: [0, 0, 0], fov: 70, easing: 'linear', dwell: 0 },
      { id: 'k4', t: 6, pos: [22, 70, 18], rot: [0, 0, 0], fov: 70, easing: 'linear', dwell: 0 }
    ],
    cues: []
  }
  const velSamples = sampleTrajectoryWithVelocity(curvedShot, 40)
  assert.equal(velSamples.length, 41)
  // Inside segment k2->k3 (t in [2.25, 3.75]), speeds should be nearly constant
  const segSpeeds = velSamples.filter((s) => s.t >= 2.25 && s.t <= 3.75).map((s) => s.speedBlocksPerSec)
  const minSpd = Math.min(...segSpeeds)
  const maxSpd = Math.max(...segSpeeds)
  assert.ok(maxSpd / Math.max(minSpd, 1e-4) < 1.15, `constantSpeed variance too high: min=${minSpd} max=${maxSpd}`)

  // 3. Orbit Helix generator + Retiming (scale, equalize, reverse)
  const helix = buildOrbitHelixShot({ centerPos: [10, 64, -10], radius: 12, turns: 1, startYOffset: 2, endYOffset: 10, duration: 8, samples: 9 })
  assert.equal(helix.keyframes.length, 9)
  assert.equal(helix.constantSpeed, true)
  assert.ok(Math.abs(helix.keyframes[8].pos[1] - 74) < 0.05)

  const scaled = scaleShotDuration(helix, 4.0)
  assert.ok(Math.abs(getShotDuration(scaled) - 4.0) < 1e-3)
  const eq = equalizeShotTiming(curvedShot)
  assert.ok(eq.keyframes[2].t - eq.keyframes[1].t > (eq.keyframes[1].t - eq.keyframes[0].t) * 5, 'equalize should allocate more time to longer spatial span')
  const rev = reverseShotKeyframes(helix)
  assert.deepEqual(rev.keyframes[0].pos, helix.keyframes[helix.keyframes.length - 1].pos)

  // 4. Store Groups CRUD, export/import pack, keyframe thumb preservation, and sidecar export
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-v030-'))
  try {
    const store = new CinemaStore(dir)
    const grp = store.createGroup({ name: '第一幕 开场', color: '#5b9bff' })
    const s1 = store.createShot({
      name: '空镜1',
      groupId: grp.id,
      tags: ['intro', 'aerial'],
      keyframes: [
        { t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70, thumbDataUrl: 'data:image/bmp;base64,Qk0=' },
        { t: 0.2, pos: [10, 72, 0], rot: [0, 45, 0], fov: 65 }
      ]
    })
    assert.equal(store.listShotsInGroup(grp.id).length, 1)

    // Updating keyframe without passing thumbDataUrl MUST preserve existing thumbnail (both upsertKeyframe & saveShot)
    const kf0 = s1.keyframes[0]
    const up = store.upsertKeyframe(s1.id, { ...kf0, fov: 60, thumbDataUrl: undefined })
    assert.equal(up.keyframe.thumbDataUrl, 'data:image/bmp;base64,Qk0=')
    const savedPreserve = store.saveShot({
      id: s1.id,
      keyframes: [{ id: kf0.id, t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 62 }, s1.keyframes[1]]
    })
    assert.equal(savedPreserve.keyframes[0].thumbDataUrl, 'data:image/bmp;base64,Qk0=')

    // Regression for Review #6: shrinking shot duration via updateShot / retiming MUST actually shrink duration
    const longShot = store.createShot({
      name: 'ShrinkTest',
      keyframes: [
        { t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70 },
        { t: 10, pos: [10, 70, 0], rot: [0, 0, 0], fov: 70 }
      ]
    })
    assert.equal(longShot.duration, 10)
    const shrunk = store.updateShot(longShot.id, scaleShotDuration(longShot, 5.0))
    assert.equal(shrunk.duration, 5)
    assert.equal(getShotDuration(shrunk), 5)

    // Export group pack & re-import
    const packJson = store.exportGroupPackJson(grp.id)
    const parsedPack = JSON.parse(packJson)
    assert.equal(parsedPack.format, 'nemc-cinema-group-pack')
    const reimp = store.importShotJson(packJson)
    assert.equal(reimp.length, 1)

    // Deleting group moves shots cleanly to ungrouped (groupId=null)
    assert.equal(store.deleteGroup(grp.id), true)
    assert.equal(store.getShot(s1.id).groupId, null)

    // Sidecar .cinema.meta.json + group subfolder batch render
    const grp2 = store.createGroup({ name: 'Act2_Factory', color: '#6cc349' })
    store.moveShotToGroup(s1.id, grp2.id)
    let activeCap = null
    const mockHost = {
      context: { dataDir: dir },
      tasks: { start: async () => 't_v3', progress: async () => {}, log: async () => {}, finish: async () => {}, onCancel: () => () => {} },
      ui: { registerMediaArtifact: async (p) => `nw-media://artifact/${p.length}` },
      testing: {
        listInstances: async () => [{ instanceId: 'i_v3', state: 'ready', gamePid: 999 }],
        mcdkBridge: {
          callTool: async (_id, tool, args) => {
            if (tool === 'cinema_start_capture') {
              activeCap = args.outputPath
              return { ok: true, structured: { ok: true, outputPath: args.outputPath } }
            }
            if (tool === 'cinema_stop_capture') {
              if (activeCap) writeFileSync(activeCap, Buffer.from('MP4_V3'))
              return { ok: true, structured: { ok: true, outputPath: activeCap, framesWritten: 12, durationSec: 0.2, bytes: 6, resolution: '1920x1080', codec: 'libx264' } }
            }
            if (tool === 'cinema_status') {
              return {
                ok: true,
                structured: {
                  ok: true,
                  backend: 'd3d12',
                  resolution: '1920x1080',
                  framesCaptured: 12,
                  steppedFrames: 12,
                  maxFramesReached: true
                }
              }
            }
            if (tool === 'cinema_grab_thumbnail') {
              return { ok: true, structured: { ok: true, dataUrl: 'data:image/bmp;base64,Qk0=' } }
            }
            return { ok: true, structured: { ok: true } }
          },
          executeCode: async (_id, _side, code) => {
            let env
            if (code.includes('pick_look_at_target')) {
              env = JSON.stringify({ ok: true, data: { pos: [42.5, 65.5, -12.5], source: 'raycast' } })
            } else if (code.includes('get_status')) {
              env = JSON.stringify({ ok: true, data: { state: 'completed', t: 0.2 } })
            } else {
              env = JSON.stringify({ ok: true, data: { pos: [1, 70, 2], rot: [5, 90, 0], fov: 70 } })
            }
            return { ok: true, output: `Code executed successfully on client.\nReturn type: str\nReturn repr: '${env}'\nReturn value JSON: ${JSON.stringify(env)}` }
          }
        }
      }
    }
    const bridge = new CinemaBridge(mockHost)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'mock' })
    const orch = new CinemaOrchestrator({ hostApi: mockHost, store, bridge })

    const batchRes = await orch.startBatch({
      instanceId: 'i_v3',
      groupId: grp2.id,
      overrides: { mode: 'framestep', fps: 30, warmupChunks: false, exportMetaSidecar: true }
    })
    assert.equal(batchRes.ok, true)
    assert.equal(batchRes.completedTakes.length, 1)
    assert.ok(batchRes.completedTakes[0].outputPath.includes('Act2_Factory'), 'group batch output must live in group subfolder')
    const sidecarPath = batchRes.completedTakes[0].metaPath
    assert.ok(sidecarPath && existsSync(sidecarPath), '.cinema.meta.json sidecar must be created')
    const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'))
    assert.equal(sidecar.schema, 'nemc-cinema-meta/1')
    assert.ok(Array.isArray(sidecar.frames) && sidecar.frames.length >= 6)

    // Alignment interactions: pickLookAtForKeyframe & overwriteKeyframeFromGame
    const pickRes = await orch.pickLookAtForKeyframe('i_v3', s1.id, s1.keyframes[0].id)
    assert.equal(pickRes.ok, true)
    assert.deepEqual(pickRes.keyframe.lookAt, [42.5, 65.5, -12.5])

    // Worker MCP new tools (list_groups, save_group, delete_group, toggle_3d_path, focus_keyframe)
    const wDir = mkdtempSync(join(tmpdir(), 'nemc-cinema-v030-w-'))
    try {
      const mockApi = {
        context: { pluginId: 'nemc-cinema', version: '0.3.0', dataDir: wDir, sharedDir: async () => null },
        storage: { getState: async () => 0, setState: async () => {} },
        projects: { list: async () => [] },
        testing: mockHost.testing,
        ui: { setViewSchema: async () => {}, postIframeMessage: async () => {}, registerMediaArtifact: async (p) => `nw-media://artifact/${p.length}` },
        tasks: mockHost.tasks
      }
      await worker.activate(mockApi)
      const sg = await worker.onMcpToolCall('save_group', { name: 'MCP组', color: '#e3a93d' })
      assert.equal(sg.ok, true)
      const lg = await worker.onMcpToolCall('list_groups', {})
      assert.equal(lg.groups.length, 1)
      const t3d = await worker.onMcpToolCall('toggle_3d_path', { enabled: true })
      assert.equal(t3d.ok, true)
      const fk = await worker.onMcpToolCall('focus_keyframe', { keyframeIndex: 0 })
      assert.equal(fk.ok, true)
      const dg = await worker.onMcpToolCall('delete_group', { groupId: sg.group.id })
      assert.equal(dg.ok, true)
      await worker.deactivate()
    } finally {
      rmSync(wDir, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.4.0: Realtime Audio Capture, M3 Cues, M4 Overlay Engine + 3D Projection + Real FFmpeg Compositor & Stems', async () => {
  const { execFileSync } = await import('node:child_process')
  const { existsSync, statSync } = await import('node:fs')
  const { resolve } = await import('node:path')
  const { analyzeAudioVolume, compositeTake, probeVideoMeta } = await import('../src/compositor.mjs')
  const {
    buildOverlayTemplateHtml,
    encodeRgbaToPng,
    projectWorldToScreen,
    renderStaticOverlayPng
  } = await import('../src/overlay-engine.mjs')
  const worker = await import('../src/index.mjs')

  // 1. Manifest & UI invariants for v0.4.0 (zero native <select>, zero type="checkbox", 19 Chinese MCP tools)
  const manifest = JSON.parse(readFileSync(resolve('plugin.json'), 'utf8'))
  assert.equal(manifest.version, '0.4.0')
  assert.ok(manifest.permissions.includes('ui:offscreen-renderer'))
  assert.equal(manifest.contributes.mcpTools.length, 19)
  assert.ok(manifest.contributes.mcpTools.some((t) => t.name === 'save_overlay'))
  assert.ok(manifest.contributes.mcpTools.some((t) => t.name === 'delete_overlay'))
  const html = readFileSync(resolve('ui/index.html'), 'utf8')
  assert.equal(/<select\b/i.test(html), false, 'ui/index.html must contain ZERO native <select>')
  assert.equal(/type=["']checkbox["']/i.test(html), false, 'ui/index.html must contain ZERO native checkbox')
  assert.ok(html.includes('id="set-record-audio"'))
  assert.ok(html.includes('id="right-tab-overlay"'))

  // 2. 3D World-to-Screen projection accuracy (camera at [0,70,0] facing +Z yaw=0 pitch=0)
  const centerProj = projectWorldToScreen([0, 70, 10], { pos: [0, 70, 0], rot: [0, 0, 0], fov: 70 }, 1920, 1080)
  assert.equal(centerProj.visible, true)
  assert.ok(Math.abs(centerProj.x - 960) < 1.0, `center X should be ~960, got ${centerProj.x}`)
  assert.ok(Math.abs(centerProj.y - 540) < 1.0, `center Y should be ~540, got ${centerProj.y}`)
  const behindProj = projectWorldToScreen([0, 70, -10], { pos: [0, 70, 0], rot: [0, 0, 0], fov: 70 }, 1920, 1080)
  assert.equal(behindProj.visible, false)

  // 3. Pure-Node RGBA -> PNG encoder produces valid PNG signature & IHDR
  const rgba = new Uint8Array(16 * 16 * 4)
  rgba.fill(200)
  const pngBuf = encodeRgbaToPng(rgba, 16, 16)
  assert.equal(pngBuf[0], 137)
  assert.equal(pngBuf[1], 80)
  assert.equal(pngBuf[2], 78)
  assert.equal(pngBuf[3], 71)
  assert.ok(buildOverlayTemplateHtml({ source: { template: 'lower_third', title: '测试标题' } }, 1920, 1080).includes('onCinemaFrame'))

  // 4. Real FFmpeg Compositor test (runs full transcode/mux when ffmpeg is on PATH; pure-Node bundle check on headless CI)
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-v040-'))
  try {
    let hasFfmpeg = false
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'pipe', windowsHide: true })
      hasFfmpeg = true
    } catch {
      hasFfmpeg = false
    }

    const rawMp4 = join(dir, 'raw.mp4')
    const wavPath = join(dir, 'game.wav')
    const outMp4 = join(dir, 'master.mp4')

    const mockOffscreenHost = {
      ui: {
        renderOffscreenHtml: async () => ({ pngBase64: pngBuf.toString('base64'), width: 16, height: 16 })
      }
    }
    const statPng = await renderStaticOverlayPng({
      overlay: { type: 'html', inT: 0, outT: 1.5, source: { template: 'lower_third', title: 'Test' } },
      width: 640,
      height: 360,
      hostApi: mockOffscreenHost
    })
    assert.equal(statPng.backend, 'workbench-offscreen')

    if (hasFfmpeg) {
      // Generate 1.5s 640x360 test video and 1.5s 440Hz stereo 48kHz WAV via real FFmpeg
      execFileSync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30', '-t', '1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', rawMp4],
        { stdio: 'pipe', windowsHide: true }
      )
      execFileSync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '1.5', '-ac', '2', '-c:a', 'pcm_s16le', wavPath],
        { stdio: 'pipe', windowsHide: true }
      )

      const compRes = await compositeTake({
        ffmpegPath: 'ffmpeg',
        rawVideoPath: rawMp4,
        outputVideoPath: outMp4,
        exportCleanPlate: true,
        gameAudioWavPath: wavPath,
        audioExportMode: 'both',
        overlays: [
          {
            id: 'ov_1',
            name: '片头标题',
            type: 'html',
            enabled: true,
            inT: 0.1,
            outT: 1.3,
            zIndex: 10,
            opacity: 1,
            fadeInSec: 0.2,
            fadeOutSec: 0.2,
            anchor: { mode: 'screen', x: 0.5, y: 0.8, scale: 1 },
            source: { template: 'lower_third', title: '终界网络', subtitle: '全自动物流' }
          }
        ],
        fps: 30,
        codec: 'libx264',
        hostApi: null // also verifies zero-dep fallback rasterizer end-to-end with real FFmpeg!
      })
      assert.equal(compRes.ok, true)
      assert.equal(compRes.overlaysApplied, 1)
      assert.equal(compRes.hasAudio, true)
      assert.ok(compRes.cleanPlatePath && existsSync(compRes.cleanPlatePath), 'Clean Plate MP4 must exist')
      assert.ok(compRes.stemsDir && existsSync(join(compRes.stemsDir, 'track_game.wav')), 'Stems track_game.wav must exist')
      assert.ok(existsSync(join(compRes.stemsDir, 'video_only.mp4')), 'Stems video_only.mp4 must exist')
      assert.ok(existsSync(join(compRes.stemsDir, 'audio_manifest.json')), 'Stems manifest must exist')

      const probed = await probeVideoMeta('ffmpeg', outMp4)
      assert.equal(probed.hasAudio, true, 'Master MP4 must contain muxed audio stream')
      assert.equal(probed.width, 640)
      const vol = await analyzeAudioVolume('ffmpeg', outMp4)
      assert.equal(vol.ok, true)
      assert.ok(vol.maxVolumeDb > -30, `Master MP4 audio must be non-silent (440Hz sine), got ${vol.maxVolumeDb}dB`)
    } else {
      writeFileSync(rawMp4, Buffer.from('CI_STUB_MP4_DATA'))
    }

    // 5. Orchestrator realtime WASAPI audio capture + stems + MCP save_overlay / delete_overlay
    const store = new CinemaStore(dir)
    const s = store.createShot({
      name: 'RealtimeAudioTest',
      keyframes: [
        { t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70 },
        { t: 0.5, pos: [5, 70, 0], rot: [0, 0, 0], fov: 70 }
      ],
      cues: [{ t: 0.1, type: 'sound', payload: { sound: 'random.levelup' } }]
    })
    assert.equal(s.cues[0].type, 'sound')

    let activeCap = null
    let activeAud = null
    const toolLog = []
    const mockHost = {
      context: { dataDir: dir },
      tasks: { start: async () => 't_v4', progress: async () => {}, log: async () => {}, finish: async () => {}, onCancel: () => () => {} },
      ui: {
        setViewSchema: async () => {},
        postIframeMessage: async () => {},
        registerMediaArtifact: async (p) => `nw-media://artifact/${p.length}`
      },
      storage: { getState: async () => 0, setState: async () => {} },
      projects: { list: async () => [] },
      testing: {
        listInstances: async () => [{ instanceId: 'i_v4', state: 'ready', gamePid: 1234 }],
        mcdkBridge: {
          callTool: async (_id, tool, args) => {
            toolLog.push(tool)
            if (tool === 'cinema_start_capture') {
              activeCap = args.outputPath
              return { ok: true, structured: { ok: true, outputPath: args.outputPath } }
            }
            if (tool === 'cinema_stop_capture') {
              if (activeCap) writeFileSync(activeCap, readFileSync(rawMp4))
              return { ok: true, structured: { ok: true, outputPath: activeCap, framesWritten: 15, durationSec: 0.5, bytes: statSync(rawMp4).size, resolution: '640x360', codec: 'libx264' } }
            }
            if (tool === 'cinema_start_audio_capture') {
              activeAud = args.outputPath
              return { ok: true, structured: { ok: true, captureMode: 'process_loopback' } }
            }
            if (tool === 'cinema_stop_audio_capture') {
              if (activeAud && hasFfmpeg && existsSync(wavPath)) writeFileSync(activeAud, readFileSync(wavPath))
              return { ok: true, structured: { ok: true, captureMode: 'process_loopback', durationSec: 0.5, peakDb: -3.0 } }
            }
            if (tool === 'cinema_status') {
              return { ok: true, structured: { ok: true, backend: 'd3d12', framesCaptured: 15, maxFramesReached: true } }
            }
            return { ok: true, structured: { ok: true } }
          },
          executeCode: async (_id, _side, code) => {
            const env = code.includes('get_status')
              ? JSON.stringify({ ok: true, data: { state: 'completed', t: 0.5 } })
              : JSON.stringify({ ok: true, data: {} })
            return { ok: true, output: `Return value JSON: ${JSON.stringify(env)}` }
          }
        }
      }
    }
    const bridge = new CinemaBridge(mockHost)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'real' })
    const orch = new CinemaOrchestrator({ hostApi: mockHost, store, bridge })
    const customOutDir = join(dir, 'custom_exports')
    const rtTake = await orch.startTake({
      instanceId: 'i_v4',
      shotId: s.id,
      overrides: { mode: 'realtime', fps: 30, warmupChunks: false, recordAudio: true, audioExportMode: 'both', outputDir: customOutDir }
    })
    assert.equal(rtTake.ok, true)
    assert.ok(toolLog.includes('cinema_start_audio_capture'), 'realtime with recordAudio=true must start WASAPI audio capture')
    assert.ok(toolLog.includes('cinema_stop_audio_capture'))
    assert.equal(rtTake.take.audioMode, 'process_loopback')
    // Unified per-take bundle verification: takeDir, stems/, take.manifest.json, mirrored custom exportDir
    assert.ok(rtTake.take.takeDir && existsSync(rtTake.take.takeDir), 'unified takeDir must exist')
    assert.ok(rtTake.take.manifestPath && existsSync(rtTake.take.manifestPath), 'take.manifest.json must exist')
    if (hasFfmpeg) {
      assert.ok(rtTake.take.stemsDir && rtTake.take.stemsDir.endsWith('stems') && existsSync(join(rtTake.take.stemsDir, 'track_game.wav')))
    }
    assert.ok(rtTake.take.exportDir && existsSync(join(rtTake.take.exportDir, 'take.manifest.json')), 'custom outputDir must mirror unified bundle')
    assert.ok(rtTake.take.exportMasterPath && existsSync(rtTake.take.exportMasterPath))

    // resolveTakeTargetPath must prefer custom exportDir for folder/master/stems/meta navigation
    const rFolder = worker.resolveTakeTargetPath(rtTake.take, 'folder')
    assert.equal(rFolder.path, rtTake.take.exportDir)
    assert.equal(rFolder.selectFile, false)
    const rMaster = worker.resolveTakeTargetPath(rtTake.take, 'master')
    assert.equal(rMaster.path, rtTake.take.exportMasterPath)
    assert.equal(rMaster.selectFile, true)
    if (hasFfmpeg) {
      const rStems = worker.resolveTakeTargetPath(rtTake.take, 'stems')
      assert.equal(rStems.path, join(rtTake.take.exportDir, 'stems'))
      assert.equal(rStems.selectFile, false)
    }

    // MCP save_overlay & delete_overlay
    await worker.activate({ ...mockHost, context: { pluginId: 'nemc-cinema', version: '0.4.0', dataDir: dir, sharedDir: async () => null } })
    const ovSave = await worker.onMcpToolCall('save_overlay', {
      shotId: s.id,
      overlay: {
        id: '../../evil%d',
        name: '机械标注',
        type: 'html',
        inT: 0.2,
        outT: 2.0,
        zIndex: 25,
        anchor: { mode: 'world', worldPos: [10, 70, 5], offsetX: 12, offsetY: -8 },
        source: { template: 'machine_callout', title: '搅拌机', html: '<div>custom</div>' }
      }
    })
    assert.equal(ovSave.ok, true)
    assert.equal(ovSave.overlay.name, '机械标注')
    assert.ok(/^[A-Za-z0-9_-]{1,64}$/.test(ovSave.overlay.id), 'unsafe overlay.id must be sanitized')
    assert.equal(ovSave.overlay.source.width, 0, 'unset overlay width must remain 0')

    // Partial update MUST preserve existing anchor.worldPos, zIndex & source.html!
    const ovPatch = await worker.onMcpToolCall('save_overlay', {
      shotId: s.id,
      overlay: { id: ovSave.overlay.id, source: { title: '搅拌机 Pro' } }
    })
    assert.equal(ovPatch.ok, true)
    assert.equal(ovPatch.overlay.zIndex, 25)
    assert.deepEqual(ovPatch.overlay.anchor.worldPos, [10, 70, 5])
    assert.equal(ovPatch.overlay.source.html, '<div>custom</div>')
    assert.equal(ovPatch.overlay.source.title, '搅拌机 Pro')

    // Real @etrnex-studio/jsonui-engine rendering check on our own cinema_guides_overlay.json!
    if (existsSync('D:/JSONUI-Engine-PKG/dist/index.js')) {
      const { renderJsonUiOverlayPng } = await import('../src/overlay-engine.mjs')
      const jRes = await renderJsonUiOverlayPng(
        {
          type: 'jsonui',
          source: {
            jsonUiDir: resolve('packs/cinema_director_rp/ui'),
            screenName: 'cinema_guides_overlay',
            width: 320,
            height: 180
          }
        },
        320,
        180
      )
      assert.ok(jRes.pngBuffer.length > 100 && jRes.pngBuffer[0] === 137 && jRes.pngBuffer[1] === 80)
      assert.ok(jRes.width >= 320 && jRes.height >= 180)
    }

    const ovDel = await worker.onMcpToolCall('delete_overlay', { shotId: s.id, overlayId: ovSave.overlay.id })
    assert.equal(ovDel.ok, true)
    assert.equal(ovDel.remaining, 0)
    await worker.deactivate()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FMOD NRT single-pass lockstep audio in framestep mode, failure teardown & non-muting blank HUD', async () => {
  const { resolve } = await import('node:path')
  // Regression guard: CinemaBlankHudScreen must keep is_showing_menu=false so Bedrock never mutes FMOD world audio
  const blankHud = JSON.parse(readFileSync(resolve('packs/cinema_director_rp/ui/cinema_blank_hud.json'), 'utf8'))
  assert.equal(blankHud.main.is_showing_menu, false, 'cinema_blank_hud.json must set is_showing_menu=false to avoid muting FMOD audio')

  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-fmod-nrt-'))
  try {
    const store = new CinemaStore(dir)
    const shot = store.createShot({
      name: 'FMOD NRT Lockstep Shot',
      keyframes: [
        { t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70 },
        { t: 0.5, pos: [5, 70, 0], rot: [0, 20, 0], fov: 70 }
      ]
    })

    const calls = []
    let activeCap = null
    let failStartCapture = false
    const mockHost = {
      context: { dataDir: dir },
      tasks: {
        start: async () => 't_nrt',
        progress: async () => {},
        log: async () => {},
        finish: async () => {},
        onCancel: () => () => {}
      },
      ui: { registerMediaArtifact: async () => 'nw-media://artifact/nrt' },
      testing: {
        listInstances: async () => [{ instanceId: 'i_nrt', state: 'ready', gamePid: null }],
        mcdkBridge: {
          callTool: async (_id, tool, args) => {
            calls.push({ tool, args })
            if (tool === 'cinema_start_audio_capture') {
              return { ok: true, structured: { ok: true, captureMode: args.nrtLockstep ? 'fmod_nrt' : 'fmod_dsp', sampleRate: 48000 } }
            }
            if (tool === 'cinema_stop_audio_capture') {
              return { ok: true, structured: { ok: true, captureMode: 'fmod_nrt', durationSec: 0.5, peakDb: -12.0 } }
            }
            if (tool === 'cinema_start_capture') {
              if (failStartCapture) return { ok: false, structured: { ok: false, error: 'mock GPU failure' } }
              activeCap = args.outputPath
              return { ok: true, structured: { ok: true, outputPath: args.outputPath } }
            }
            if (tool === 'cinema_status') {
              return { ok: true, structured: { ok: true, framesCaptured: 30, maxFramesReached: true } }
            }
            if (tool === 'cinema_stop_capture') {
              if (activeCap) writeFileSync(activeCap, Buffer.from('MOCK_MP4'))
              return { ok: true, structured: { ok: true, outputPath: activeCap, framesWritten: 30, durationSec: 0.5, bytes: 8 } }
            }
            return { ok: true, structured: { ok: true } }
          },
          executeCode: async () => {
            const env = JSON.stringify({ ok: true, data: { state: 'completed', t: 0.5 } })
            return { ok: true, output: `Return value JSON: ${JSON.stringify(env)}` }
          }
        }
      }
    }

    const bridge = new CinemaBridge(mockHost)
    bridge.detectFfmpeg = async () => ({ ok: true, path: 'ffmpeg', version: 'mock' })
    const orch = new CinemaOrchestrator({ hostApi: mockHost, store, bridge })

    // 1. Framestep mode: must start fmod_nrt BEFORE cinema_start_capture, and stop AFTER cinema_stop_capture
    const res = await orch.startTake({
      instanceId: 'i_nrt',
      shotId: shot.id,
      overrides: { mode: 'framestep', fps: 60, warmupChunks: false, recordAudio: true }
    })
    assert.equal(res.ok, true)
    assert.equal(res.take.audioMode, 'fmod_nrt')
    const audStartIdx = calls.findIndex((c) => c.tool === 'cinema_start_audio_capture')
    const vidStartIdx = calls.findIndex((c) => c.tool === 'cinema_start_capture')
    const vidStopIdx = calls.findIndex((c) => c.tool === 'cinema_stop_capture')
    const audStopIdx = calls.findIndex((c) => c.tool === 'cinema_stop_audio_capture')
    assert.ok(audStartIdx >= 0 && audStartIdx < vidStartIdx, 'FMOD NRT must start BEFORE framestep video capture')
    assert.equal(calls[audStartIdx].args.audioSource, 'fmod')
    assert.equal(calls[audStartIdx].args.nrtLockstep, true)
    assert.equal(calls[audStartIdx].args.stepFps, 60)
    assert.ok(audStopIdx > vidStopIdx, 'FMOD NRT must stop AFTER video capture finishes')

    // 2. If cinema_start_capture fails after FMOD NRT started, must ALWAYS call cinema_stop_audio_capture to restore WASAPI
    calls.length = 0
    failStartCapture = true
    const failRes = await orch.startTake({
      instanceId: 'i_nrt',
      shotId: shot.id,
      overrides: { mode: 'framestep', fps: 60, warmupChunks: false, recordAudio: true }
    })
    assert.equal(failRes.ok, false)
    assert.ok(calls.some((c) => c.tool === 'cinema_start_audio_capture'))
    assert.ok(calls.some((c) => c.tool === 'cinema_stop_audio_capture'), 'must restore FMOD output if video start fails')

    // 3. followPlayer defaults to true when hidePlayer=true, auto-disables when hidePlayer=false (3rd-person shots)
    const defSess = orch.buildSessionConfig(store.getSettings())
    assert.equal(defSess.followPlayer, true, 'followPlayer must default to true when hidePlayer is enabled')
    const visSess = orch.buildSessionConfig({ ...store.getSettings(), hidePlayer: false })
    assert.equal(visSess.followPlayer, false, 'followPlayer must auto-disable when hidePlayer is false')
    const explicitSess = orch.buildSessionConfig({ ...store.getSettings(), hidePlayer: false }, { followPlayer: true })
    assert.equal(explicitSess.followPlayer, true, 'explicit followPlayer override must be respected')

    // 4. Framerate-cap / VSync watchdog deadlock detector surfaces actionable Chinese diagnostic toast
    failStartCapture = false
    const diagStateEvents = []
    const diagLogs = []
    mockHost.testing.mcdkBridge.callTool = async (_id, tool, args) => {
      if (tool === 'cinema_start_capture') {
        activeCap = args.outputPath
        return { ok: true, structured: { ok: true, outputPath: args.outputPath } }
      }
      if (tool === 'cinema_status') {
        return {
          ok: true,
          structured: {
            ok: true,
            framesCaptured: 30,
            maxFramesReached: true,
            watchdogTriggers: 6,
            avgFrameGapMs: 1520,
            avgPresentMs: 0.04
          }
        }
      }
      if (tool === 'cinema_stop_capture') {
        if (activeCap) writeFileSync(activeCap, Buffer.from('MOCK_MP4'))
        return {
          ok: true,
          structured: {
            ok: true,
            outputPath: activeCap,
            framesWritten: 30,
            durationSec: 0.5,
            bytes: 8,
            watchdogTriggers: 6,
            avgFrameGapMs: 1520,
            avgPresentMs: 0.04
          }
        }
      }
      return { ok: true, structured: { ok: true } }
    }
    const diagOrch = new CinemaOrchestrator({
      hostApi: mockHost,
      store,
      bridge,
      onLog: (l) => diagLogs.push(l),
      onStateChange: (extra) => diagStateEvents.push(extra)
    })
    const diagRes = await diagOrch.startTake({
      instanceId: 'i_nrt',
      shotId: shot.id,
      overrides: { mode: 'framestep', fps: 120, warmupChunks: false, recordAudio: false, watchdogMs: 1500 }
    })
    assert.equal(diagRes.ok, true)
    assert.ok(
      diagStateEvents.some((e) => e?.toast?.tone === 'warning' && e.toast.text.includes('最大帧率') && e.toast.text.includes('无限制')),
      'must surface framerate-cap conflict warning toast when watchdogTriggers >= 3 with low avgPresentMs'
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('full-repo audit regressions: previewGroupSequence init, callNativeTool no-retry & UI 2D/3D invariants', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'nemc-cinema-audit-'))
  try {
    const store = new CinemaStore(dir)
    const grp = store.createGroup({ name: 'Audit Group', color: '#5b9bff' })
    const s1 = store.createShot({
      name: 'Seq Shot 1',
      groupId: grp.id,
      keyframes: [
        { t: 0, pos: [0, 70, 0], rot: [0, 0, 0], fov: 70 },
        { t: 0.4, pos: [4, 70, 0], rot: [0, 45, 0], fov: 70 }
      ]
    })

    // 1. previewGroupSequence must work without setHostApi() ever being called (P0-1)
    let previewCalls = 0
    const mockHost = {
      testing: {
        listInstances: async () => [{ instanceId: 'i_aud', state: 'ready', gamePid: 99123 }],
        mcdkBridge: {
          callTool: async (_id, tool) => {
            if (tool === 'cinema_start_capture') {
              return { ok: true, structured: { ok: false, error: 'logical reject' } }
            }
            return { ok: true, structured: { ok: true } }
          },
          executeCode: async (_id, _side, code) => {
            if (code.includes('preview_shot')) previewCalls += 1
            const env = JSON.stringify({ ok: true, data: { state: 'completed', t: 0.4 } })
            return { ok: true, output: `Return value JSON: ${JSON.stringify(env)}` }
          }
        }
      }
    }
    const bridge = new CinemaBridge(mockHost)
    let pipeFallbackCalls = 0
    bridge.callNamedPipe = async () => {
      pipeFallbackCalls += 1
      return { ok: true }
    }
    // 2. callNativeTool must NOT retry structured logical { ok: false } via Named Pipe (P1-10)
    const logicRes = await bridge.callNativeTool({ instanceId: 'i_aud', gamePid: 99123 }, 'cinema_start_capture', {})
    assert.equal(logicRes.ok, false)
    assert.equal(pipeFallbackCalls, 0, 'structured logical failure must not trigger Named Pipe retry')

    const orch = new CinemaOrchestrator({ hostApi: mockHost, store, bridge })
    const seqRes = await orch.previewGroupSequence('i_aud', grp.id)
    assert.equal(seqRes.ok, true)
    assert.equal(previewCalls, 1, 'previewGroupSequence must actually play shots even when setHostApi was never called')
    assert.ok(s1.id)

    // 3. UI 2D/3D editor upgrades preserve strict zero-native-control & CSP invariants
    const html = readFileSync(join(process.cwd(), 'ui', 'index.html'), 'utf8')
    const appJs = readFileSync(join(process.cwd(), 'ui', 'app.js'), 'utf8')
    assert.ok(!/<select[\s>]/i.test(html), 'ui/index.html must contain zero native <select>')
    assert.ok(!/type\s*=\s*["']checkbox["']/i.test(html), 'ui/index.html must contain zero native checkbox inputs')
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), 'ui/index.html must contain zero inline <script>')
    assert.ok(!/\son[a-z]+\s*=/i.test(html), 'ui/index.html must contain zero inline on*= handlers')
    assert.ok(!/\binnerHTML\b|\beval\s*\(/.test(appJs), 'ui/app.js must contain zero innerHTML or eval')
    assert.ok(html.includes('data-plane2d="xy"') && html.includes('data-view3d="top"'), '2D plane switcher & 3D quick view controls present')
    assert.ok(appJs.includes('intersectHorizPlane') && appJs.includes('intersectVerticalLine'), '3D direct ray-plane & Y-axis editing present')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
