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

    // Preview shot passes startT (NOT startAt)
    const prevRes = await orch.previewShot('inst_1', shotA.id, 0.1)
    assert.equal(prevRes.ok, true)
    const playCall = calls.find((c) => c[0] === 'py' && c[2].includes('b.play('))
    assert.ok(playCall)
    const b64Match = /b64decode\('([^']+)'\)/.exec(playCall[2])
    const decodedPlayOpts = JSON.parse(Buffer.from(b64Match[1], 'base64').toString('utf8'))
    assert.equal(decodedPlayOpts.startT, 0.1)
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
  assert.equal(manifest.contributes.mcpTools.length, 12)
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
        fastStop: true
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
