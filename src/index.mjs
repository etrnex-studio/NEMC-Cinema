import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CinemaBridge } from './bridge.mjs'
import { CinemaOrchestrator } from './orchestrator.mjs'
import { CinemaStore } from './store.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = dirname(__dirname)
const NATIVE_MCDK_DLL = join(PLUGIN_ROOT, 'native', 'win-x64', 'nemc_cinema_mcdk.dll')
const NATIVE_HOOK_DLL = join(PLUGIN_ROOT, 'native', 'win-x64', 'nemc_cinema_hook.dll')

const IFRAME_VIEW_IDS = ['cinema-studio']
const HEALTH_POLL_INTERVAL_MS = 4000

let hostApi = null
let store = null
let bridge = null
let orchestrator = null
let healthPollTimer = null

const runtime = {
  launchCount: 0,
  selectedInstanceId: '',
  selectedProjectId: null,
  selectedShotId: null,
  selectedTakeId: null,
  projects: [],
  instances: [],
  health: {
    mcdkDllPresent: false,
    hookDllPresent: false,
    ffmpegOk: false,
    ffmpegPath: '',
    ffmpegVersion: '',
    nativeConnected: false,
    nativeBackend: 'unknown',
    preferredBackend: 'auto',
    openglAvailable: false,
    d3d11Available: false,
    d3d12Available: false,
    activePipeline: 'pipe',
    zeroCopyAvailable: false,
    fallbackReason: '',
    avgFrameGapMs: 0,
    avgPresentMs: 0,
    avgReadbackWaitMs: 0,
    avgEncodeWaitMs: 0,
    watchdogMs: 1500,
    watchdogTriggers: 0,
    pixelFormat: '',
    nativeResolution: '',
    packReady: false
  },
  logs: ['[cinema] NEMC Cinema 导演工作台已初始化']
}

function appendLog(line) {
  const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false })
  runtime.logs = [...runtime.logs.slice(-90), `[${stamp}] ${line}`]
}

function isInsideDir(filePath, dirPath) {
  if (!filePath || !dirPath) return false
  const absFile = resolve(filePath).toLowerCase()
  const absDir = resolve(dirPath).toLowerCase()
  const sep = absDir.endsWith('\\') || absDir.endsWith('/') ? '' : '\\'
  return absFile === absDir || absFile.startsWith(absDir + sep)
}

function isAllowedStoragePath(targetPath) {
  if (!targetPath || !hostApi?.context?.dataDir) return false
  if (isInsideDir(targetPath, hostApi.context.dataDir)) return true
  const customOut = store?.getSettings()?.outputDir
  if (customOut && isInsideDir(targetPath, customOut)) return true
  // Also allow locating any historical Take whose exportDir / takeDir was recorded before outputDir changed
  if (store) {
    for (const take of store.listTakes(200)) {
      if (take.exportDir && isInsideDir(targetPath, take.exportDir)) return true
      if (take.takeDir && isInsideDir(targetPath, take.takeDir)) return true
    }
  }
  return false
}

/** Resolve the user-facing target path inside a Take's unified bundle (preferring custom exportDir if present). */
export function resolveTakeTargetPath(take, target = 'master') {
  if (!take || typeof take !== 'object') return { path: '', selectFile: true }
  const preferExport = Boolean(take.exportDir && existsSync(take.exportDir))
  const baseDir = preferExport
    ? take.exportDir
    : (take.takeDir && existsSync(take.takeDir) ? take.takeDir : (take.outputPath ? dirname(take.outputPath) : ''))

  if (target === 'folder') {
    return { path: baseDir || '', selectFile: false }
  }
  if (target === 'stems') {
    const stemsCandidate = preferExport && take.stemsDir ? join(baseDir, basename(take.stemsDir)) : take.stemsDir
    if (stemsCandidate && existsSync(stemsCandidate)) return { path: stemsCandidate, selectFile: false }
    return { path: baseDir || '', selectFile: false }
  }
  if (target === 'clean') {
    const cleanCandidate = preferExport && take.cleanPlatePath ? join(baseDir, basename(take.cleanPlatePath)) : take.cleanPlatePath
    if (cleanCandidate && existsSync(cleanCandidate)) return { path: cleanCandidate, selectFile: true }
    return { path: baseDir || '', selectFile: false }
  }
  if (target === 'meta') {
    const metaCandidate = preferExport && take.metaPath ? join(baseDir, basename(take.metaPath)) : take.metaPath
    if (metaCandidate && existsSync(metaCandidate)) return { path: metaCandidate, selectFile: true }
    return { path: baseDir || '', selectFile: false }
  }
  // Default: 'master'
  const masterCandidate = preferExport && take.exportMasterPath ? take.exportMasterPath : take.outputPath
  if (masterCandidate && existsSync(masterCandidate)) return { path: masterCandidate, selectFile: true }
  if (baseDir && existsSync(baseDir)) return { path: baseDir, selectFile: false }
  return { path: masterCandidate || '', selectFile: true }
}

export function openInExplorer(targetPath, { selectFile = false } = {}) {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, error: '目标路径为空' }
  }
  const abs = resolve(targetPath)
  if (!isAllowedStoragePath(abs)) {
    return { ok: false, error: '目标路径不在允许的插件存储目录内' }
  }
  let effectiveSelect = Boolean(selectFile)
  let effectivePath = abs
  if (!effectiveSelect) {
    if (existsSync(effectivePath)) {
      try {
        if (statSync(effectivePath).isFile()) {
          effectiveSelect = true
        }
      } catch {
        // ignore stat errors
      }
    } else {
      mkdirSync(effectivePath, { recursive: true })
    }
  } else if (!existsSync(effectivePath)) {
    const parent = dirname(effectivePath)
    if (existsSync(parent) && isAllowedStoragePath(parent)) {
      effectivePath = parent
      effectiveSelect = false
    } else {
      return { ok: false, error: '找不到指定的成片文件，可能已被移动或删除' }
    }
  }

  try {
    const args = effectiveSelect ? [`/select,${effectivePath}`] : [effectivePath]
    const child = spawn('explorer.exe', args, {
      shell: false,
      detached: true,
      stdio: 'ignore'
    })
    child.unref()
    return { ok: true, path: effectivePath, selected: effectiveSelect }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

async function ensureTakeArtifacts(viewId = 'cinema-studio') {
  if (!hostApi?.ui?.registerMediaArtifact || !store) return
  const takes = store.listTakes(10)
  for (const take of takes) {
    if (!take.outputPath || !existsSync(take.outputPath)) continue
    const allowed = isInsideDir(take.outputPath, hostApi.context.dataDir) || isInsideDir(take.outputPath, PLUGIN_ROOT)
    if (!allowed) continue
    try {
      const url = await hostApi.ui.registerMediaArtifact(take.outputPath, 'video/mp4', viewId)
      if (url && url !== take.artifactUrl) {
        store.updateTakeArtifactUrl(take.id, url)
      }
    } catch {
      // ignore artifact refresh errors
    }
  }
}

async function refreshEnvironment({ probeLive = true } = {}) {
  runtime.health.mcdkDllPresent = existsSync(NATIVE_MCDK_DLL)
  runtime.health.hookDllPresent = existsSync(NATIVE_HOOK_DLL)

  if (hostApi?.projects?.list) {
    try {
      const list = await hostApi.projects.list()
      runtime.projects = Array.isArray(list) ? list : []
    } catch {
      runtime.projects = []
    }
  }

  if (bridge && store) {
    const settings = store.getSettings()
    const ff = await bridge.detectFfmpeg(settings.ffmpegPath)
    runtime.health.ffmpegOk = ff.ok
    runtime.health.ffmpegPath = ff.path
    runtime.health.ffmpegVersion = ff.version

    const instances = await bridge.listInstances()
    runtime.instances = instances.map((inst) => {
      const proj = runtime.projects.find((p) => p.id === inst.projectId)
      return { ...inst, projectName: proj?.name || inst.projectId || inst.instanceId }
    })

    if (runtime.instances.length > 0 && !runtime.instances.some((i) => i.instanceId === runtime.selectedInstanceId)) {
      const ready = runtime.instances.find((i) => i.state === 'ready') || runtime.instances[0]
      runtime.selectedInstanceId = ready.instanceId
    } else if (runtime.instances.length === 0) {
      runtime.selectedInstanceId = ''
    }

    const activeInst = runtime.instances.find((i) => i.instanceId === runtime.selectedInstanceId) || null
    if (!activeInst) {
      runtime.health.nativeConnected = false
      runtime.health.nativeBackend = 'unknown'
      runtime.health.openglAvailable = false
      runtime.health.d3d11Available = false
      runtime.health.d3d12Available = false
      runtime.health.activePipeline = 'pipe'
      runtime.health.zeroCopyAvailable = false
      runtime.health.fallbackReason = ''
      runtime.health.avgFrameGapMs = 0
      runtime.health.avgPresentMs = 0
      runtime.health.avgReadbackWaitMs = 0
      runtime.health.avgEncodeWaitMs = 0
      runtime.health.watchdogTriggers = 0
      runtime.health.pixelFormat = ''
      runtime.health.nativeResolution = ''
      runtime.health.packReady = false
    } else if (probeLive) {
      const [natSt, dirSt] = await Promise.all([
        bridge.getNativeStatus(activeInst).catch(() => ({ ok: false })),
        bridge.directorGetStatus(activeInst.instanceId).catch(() => ({ ok: false }))
      ])
      runtime.health.nativeConnected = Boolean(natSt?.ok)
      runtime.health.nativeBackend = natSt?.backend || natSt?.dxgiBackend || 'unknown'
      runtime.health.preferredBackend = natSt?.preferredBackend || store.getSettings().captureBackend || 'auto'
      runtime.health.openglAvailable = Boolean(natSt?.openglAvailable)
      runtime.health.d3d11Available = Boolean(natSt?.d3d11Available)
      runtime.health.d3d12Available = Boolean(natSt?.d3d12Available)
      runtime.health.activePipeline = natSt?.activePipeline || 'pipe'
      runtime.health.zeroCopyAvailable = Boolean(natSt?.zeroCopyAvailable)
      runtime.health.fallbackReason = typeof natSt?.fallbackReason === 'string' ? natSt.fallbackReason : ''
      runtime.health.avgFrameGapMs = Number(natSt?.avgFrameGapMs ?? 0) || 0
      runtime.health.avgPresentMs = Number(natSt?.avgPresentMs ?? 0) || 0
      runtime.health.avgReadbackWaitMs = Number(natSt?.avgReadbackWaitMs ?? 0) || 0
      runtime.health.avgEncodeWaitMs = Number(natSt?.avgEncodeWaitMs ?? 0) || 0
      runtime.health.watchdogMs = Number(natSt?.watchdogMs ?? store.getSettings().watchdogMs ?? 1500)
      runtime.health.watchdogTriggers = Number(natSt?.watchdogTriggers ?? 0)
      runtime.health.pixelFormat = natSt?.pixelFormat || ''
      runtime.health.nativeResolution =
        natSt?.resolution || (natSt?.width && natSt?.height ? `${natSt.width}x${natSt.height}` : '')
      runtime.health.packReady = Boolean(dirSt?.ok)
    }
    // When probeLive === false and activeInst exists, preserve live health instead of wiping to 'unknown'.
  }
}

let healthPollInFlight = false

function startHealthPolling() {
  stopHealthPolling()
  healthPollTimer = setInterval(async () => {
    if (!hostApi || !store || !bridge || healthPollInFlight) return
    if (orchestrator?.getJobSnapshot().active) return
    healthPollInFlight = true
    try {
      const prevKey = JSON.stringify({
        inst: runtime.instances.map((i) => `${i.instanceId}:${i.state}:${i.gamePid}`),
        nc: runtime.health.nativeConnected,
        nb: runtime.health.nativeBackend,
        d12: runtime.health.d3d12Available,
        d11: runtime.health.d3d11Available,
        gl: runtime.health.openglAvailable,
        nr: runtime.health.nativeResolution,
        pr: runtime.health.packReady
      })
      await refreshEnvironment({ probeLive: true }).catch(() => {})
      const nextKey = JSON.stringify({
        inst: runtime.instances.map((i) => `${i.instanceId}:${i.state}:${i.gamePid}`),
        nc: runtime.health.nativeConnected,
        nb: runtime.health.nativeBackend,
        d12: runtime.health.d3d12Available,
        d11: runtime.health.d3d11Available,
        gl: runtime.health.openglAvailable,
        nr: runtime.health.nativeResolution,
        pr: runtime.health.packReady
      })
      if (nextKey !== prevKey) {
        await broadcastState().catch(() => {})
      }
    } finally {
      healthPollInFlight = false
    }
  }, HEALTH_POLL_INTERVAL_MS)
  if (typeof healthPollTimer.unref === 'function') {
    healthPollTimer.unref()
  }
}

function stopHealthPolling() {
  if (healthPollTimer) {
    clearInterval(healthPollTimer)
    healthPollTimer = null
  }
}

function buildIframeStateMessage(extra = {}) {
  const shots = store ? store.listShots() : []
  const groups = store ? store.listGroups() : []
  const takes = store ? store.listTakes(50) : []
  const settings = store ? store.getSettings() : {}
  if (extra.selectedShotId !== undefined) {
    runtime.selectedShotId = extra.selectedShotId
  }
  if ((!runtime.selectedShotId || !shots.some((s) => s.id === runtime.selectedShotId)) && shots.length > 0) {
    runtime.selectedShotId = shots[0].id
  } else if (shots.length === 0) {
    runtime.selectedShotId = null
  }
  if (extra.selectedTakeId) runtime.selectedTakeId = extra.selectedTakeId
  if ((!runtime.selectedTakeId || !takes.some((t) => t.id === runtime.selectedTakeId)) && takes.length > 0) {
    runtime.selectedTakeId = takes[0].id
  }

  return {
    type: 'cinema:state',
    payload: {
      shots,
      groups,
      takes,
      projects: runtime.projects,
      instances: runtime.instances,
      settings,
      takesDir: store?.takesDir || '',
      health: { ...runtime.health },
      job: orchestrator ? orchestrator.getJobSnapshot() : { active: false, kind: 'idle', percent: 0, detail: '待命' },
      selectedShotId: runtime.selectedShotId,
      selectedTakeId: runtime.selectedTakeId,
      autoFitSpline: Boolean(extra.autoFitSpline),
      statusMessage: extra.statusMessage || '',
      toast: extra.toast || null,
      previewStarted: extra.previewStarted || null
    }
  }
}

function buildHubSchema() {
  const takes = store ? store.listTakes(5) : []
  const latestTake = takes.find((t) => typeof t.artifactUrl === 'string' && t.artifactUrl.startsWith('nw-media://')) || takes[0] || null
  const job = orchestrator ? orchestrator.getJobSnapshot() : { active: false, percent: 0, detail: '待命' }
  const shots = store ? store.listShots() : []

  const children = [
    {
      type: 'row',
      gap: 'md',
      wrap: true,
      children: [
        {
          type: 'stat',
          label: '原生捕获 Hook',
          value: runtime.health.nativeConnected
            ? `${runtime.health.nativeBackend.toUpperCase()} 在线`
            : runtime.health.mcdkDllPresent && runtime.health.hookDllPresent
              ? '已就绪'
              : '待编译',
          hint: runtime.health.nativeConnected ? runtime.health.nativeResolution || '已挂载' : '随游戏启动自动注入',
          tone: runtime.health.nativeConnected || (runtime.health.mcdkDllPresent && runtime.health.hookDllPresent) ? 'success' : 'warning'
        },
        {
          type: 'stat',
          label: 'FFmpeg 编码器',
          value: runtime.health.ffmpegOk ? '可用' : '未检测到',
          hint: runtime.health.ffmpegOk ? runtime.health.ffmpegVersion.slice(0, 36) : '请安装至 PATH',
          tone: runtime.health.ffmpegOk ? 'success' : 'error'
        },
        {
          type: 'stat',
          label: '活跃游戏实例',
          value: runtime.instances.length,
          hint: runtime.health.packReady ? '导演包在线' : '等待测试启动',
          tone: runtime.instances.length > 0 ? 'success' : 'default'
        },
        {
          type: 'stat',
          label: '镜头 / 成片数',
          value: `${shots.length} / ${store ? store.listTakes(200).length : 0}`,
          hint: `历史启动 ${runtime.launchCount} 次`
        }
      ]
    },
    {
      type: 'card',
      title: '环境检查与快捷操作',
      subtitle: '请从左侧边栏打开「Cinema 导演室」编辑运镜轨迹、关键帧与录制参数；此处用于环境健康检查与成片快捷访问。',
      children: [
        {
          type: 'row',
          gap: 'sm',
          wrap: true,
          children: [
            { type: 'button', label: '刷新硬件与实例状态', action: 'hub:refresh', variant: 'default' },
            { type: 'button', label: '打开成片存储目录', action: 'files:openTakesDir', variant: 'default' },
            ...(job.active ? [{ type: 'button', label: '停止当前录制', action: 'hub:stop', variant: 'danger' }] : [])
          ]
        },
        ...(job.active
          ? [{ type: 'progress', label: job.detail, percent: job.percent, status: 'default' }]
          : [])
      ]
    }
  ]

  if (latestTake && latestTake.artifactUrl) {
    children.push({
      type: 'mediaPreview',
      title: `最近成片预览：${latestTake.shotName} (${latestTake.resolution} @ ${latestTake.fps}fps)`,
      mediaType: 'video',
      artifactUrl: latestTake.artifactUrl,
      aspectRatio: '16/9'
    })
  } else {
    children.push({
      type: 'empty',
      title: '暂无成片 Take',
      description: '启动任意测试存档后，点击「录制」即可通过原生 GPU 捕获管线生成无黄框 MP4 并在此预览。'
    })
  }

  if (takes.length > 0) {
    children.push({
      type: 'card',
      title: '最近 Take 列表',
      children: [
        {
          type: 'table',
          columns: [
            { key: 'shotName', title: '镜头名称' },
            { key: 'mode', title: '模式', width: 96 },
            { key: 'spec', title: '规格', width: 150 },
            { key: 'duration', title: '时长', width: 72 }
          ],
          rows: takes.map((t) => ({
            shotName: t.shotName,
            mode: t.mode,
            spec: `${t.resolution} ${t.fps}fps ${t.codec}`,
            duration: `${Number(t.durationSec || 0).toFixed(1)}s`
          }))
        }
      ]
    })
  }

  children.push({
    type: 'logTail',
    title: 'Cinema 导演运行日志',
    lines: runtime.logs,
    maxLines: 60
  })

  return { type: 'column', gap: 'md', children }
}

async function broadcastState(extra = {}) {
  if (!hostApi?.ui) return
  const msg = buildIframeStateMessage(extra)
  await Promise.all([
    ...IFRAME_VIEW_IDS.map((vid) => hostApi.ui.postIframeMessage(vid, msg).catch(() => {})),
    hostApi.ui.setViewSchema('cinema-hub', buildHubSchema()).catch(() => {})
  ])
  return msg
}

const pushStudioState = broadcastState

// Worker Lifecycle Exports
export async function activate(api) {
  hostApi = api
  store = new CinemaStore(api.context.dataDir)
  bridge = new CinemaBridge(api)
  orchestrator = new CinemaOrchestrator({
    hostApi: api,
    store,
    bridge,
    onLog: (line) => appendLog(line),
    onStateChange: (extra) => {
      void broadcastState(extra)
    }
  })

  runtime.launchCount = Number((await api.storage.getState('launchCount')) ?? 0)
  runtime.selectedProjectId = store.getSettings().selectedProjectId || null

  if (api.testing?.registerLaunchHook) {
    api.testing.registerLaunchHook(async (ctx) => {
      appendLog(`LaunchHook：project=${ctx?.projectId}, save=${ctx?.saveId}, isolation=${ctx?.isolation}`)
      await broadcastState()
    })
  }

  await refreshEnvironment({ probeLive: true })
  await ensureTakeArtifacts('cinema-hub')
  startHealthPolling()
  appendLog(
    `插件已激活 v${api.context.version} (FFmpeg=${runtime.health.ffmpegOk ? 'OK' : 'MISSING'}, Hook=${runtime.health.nativeConnected ? runtime.health.nativeBackend : 'IDLE'})`
  )
  await broadcastState({ statusMessage: 'NEMC Cinema Studio 已就绪' })
}

export async function deactivate() {
  stopHealthPolling()
  if (orchestrator) {
    await orchestrator.stopActive().catch(() => {})
  }
  orchestrator = null
  bridge = null
  store = null
  hostApi = null
}

export async function onBeforeTestLaunch(ctx) {
  runtime.launchCount += 1
  if (ctx?.projectId) runtime.selectedProjectId = ctx.projectId
  await hostApi?.storage?.setState('launchCount', runtime.launchCount)
  appendLog(`onBeforeTestLaunch：存档 ${ctx?.saveId ?? '?'} 已挂载 ephemeral 导演包与原生 MCDK 插件`)
  await broadcastState()
}

export async function onInstanceEnded(ctx) {
  appendLog(`onInstanceEnded：实例 ${ctx?.instanceId ?? '?'} 已退出 (code=${ctx?.exitCode ?? '?'})`)
  if (orchestrator && orchestrator.getJobSnapshot().active) {
    await orchestrator.stopActive(ctx?.instanceId).catch(() => {})
  }
  await refreshEnvironment({ probeLive: false })
  await broadcastState({ statusMessage: '测试实例已退出' })
}

export async function onCommand(commandId, ctx) {
  if (ctx?.projectId) runtime.selectedProjectId = ctx.projectId
  if (commandId === 'refresh-status') {
    await refreshEnvironment({ probeLive: true })
    await broadcastState({ statusMessage: '状态已刷新' })
    return { ok: true, instances: runtime.instances, health: runtime.health }
  }
  if (commandId === 'start-recording') {
    const shotId = runtime.selectedShotId || store?.listShots()[0]?.id
    if (!shotId) return { ok: false, error: '没有可录制的镜头' }
    return orchestrator.startTake({ instanceId: runtime.selectedInstanceId, shotId, viewId: 'cinema-hub' })
  }
  if (commandId === 'stop-recording') {
    return orchestrator.stopActive(runtime.selectedInstanceId)
  }
  if (commandId === 'capture-keyframe') {
    const shotId = runtime.selectedShotId || store?.listShots()[0]?.id
    if (!shotId) return { ok: false, error: '请先选择镜头' }
    return orchestrator.captureKeyframe(runtime.selectedInstanceId, shotId)
  }
  return { ok: true, commandId }
}

export async function onViewAction({ viewId, action, payload = {}, projectId }) {
  if (projectId) runtime.selectedProjectId = projectId
  const p = payload && typeof payload === 'object' ? payload : {}

  switch (action) {
    case 'studio:init':
    case 'studio:refresh':
    case 'hub:refresh': {
      const reloaded = store.reloadShotsIfChanged()
      if (reloaded) appendLog('检测到 shots.json / groups.json 外部变更，已自动热重载镜头库')
      await refreshEnvironment({ probeLive: true })
      await ensureTakeArtifacts(viewId || 'cinema-studio')
      return broadcastState({
        statusMessage: reloaded ? '已从磁盘热重载镜头库并同步实例状态' : '已同步最新实例与镜头状态',
        ...(reloaded ? { toast: { tone: 'info', text: '已热重载磁盘中的最新镜头配置' } } : {})
      })
    }

    case 'shot:select': {
      if (typeof p.shotId === 'string' && store.getShot(p.shotId)) {
        runtime.selectedShotId = p.shotId
        if (store.getSettings().show3dPath) {
          void orchestrator.sync3dPath(runtime.selectedInstanceId, p.shotId, 0).catch(() => {})
        }
      }
      return { ok: true, selectedShotId: runtime.selectedShotId }
    }

    case 'instance:select': {
      runtime.selectedInstanceId = String(p.instanceId || '')
      await refreshEnvironment({ probeLive: true })
      return broadcastState({ statusMessage: `已切换实例：${runtime.selectedInstanceId || '无'}` })
    }

    case 'settings:update': {
      const silent = Boolean(p._silent)
      const patch = { ...p }
      delete patch._silent
      const updated = store.updateSettings(patch)
      if ('selectedProjectId' in patch) runtime.selectedProjectId = updated.selectedProjectId
      if ('captureBackend' in patch) {
        runtime.health.preferredBackend = updated.captureBackend
        const inst = await bridge.resolveInstance(runtime.selectedInstanceId)
        if (inst) {
          await bridge.setNativeCaptureBackend(inst, updated.captureBackend).catch(() => {})
          await refreshEnvironment({ probeLive: true })
        }
      } else if ('ffmpegPath' in patch) {
        await refreshEnvironment({ probeLive: false })
      }
      return broadcastState({
        statusMessage: '配置已更新',
        ...(silent ? {} : { toast: { tone: 'success', text: '录制配置已保存' } })
      })
    }

    case 'files:openTakesDir': {
      const targetDir = p.dir || store.getSettings().outputDir || store.takesDir
      const res = openInExplorer(targetDir, { selectFile: false })
      appendLog(res.ok ? `已打开成片存储目录：${res.path}` : `打开成片目录失败：${res.error}`)
      await broadcastState({
        statusMessage: res.ok ? `已打开目录：${res.path}` : res.error,
        toast: { tone: res.ok ? 'info' : 'error', text: res.ok ? '已在资源管理器打开成片目录' : res.error }
      })
      return res
    }

    case 'files:revealTake': {
      const take = p.takeId ? store.listTakes(200).find((t) => t.id === p.takeId) : null
      const target = typeof p.target === 'string' ? p.target : 'master'
      const resolved = take
        ? resolveTakeTargetPath(take, target)
        : { path: p.path || '', selectFile: target !== 'folder' && target !== 'stems' }
      if (!resolved.path) return { ok: false, error: '未指定成片路径' }
      const res = openInExplorer(resolved.path, { selectFile: resolved.selectFile })
      const labelMap = { folder: '成片交付目录', clean: 'Clean Plate 纯净底片', stems: '分轨目录 (stems)', meta: '相机元数据', master: '成片文件' }
      const lbl = labelMap[target] || '成片文件'
      appendLog(res.ok ? `已定位${lbl}：${res.path}` : `定位${lbl}失败：${res.error}`)
      await broadcastState({
        statusMessage: res.ok ? `已定位${lbl}：${res.path}` : res.error,
        toast: { tone: res.ok ? 'info' : 'error', text: res.ok ? `已在资源管理器打开${lbl}` : res.error }
      })
      return res
    }

    case 'shot:create': {
      const shot = store.createShot(p)
      runtime.selectedShotId = shot.id
      appendLog(`新建镜头：${shot.name}`)
      return broadcastState({
        selectedShotId: shot.id,
        statusMessage: `已创建镜头：${shot.name}`,
        toast: { tone: 'success', text: `已新建镜头「${shot.name}」` }
      })
    }

    case 'shot:duplicate': {
      const copy = store.duplicateShot(p.shotId, p.name)
      if (!copy) return { ok: false, error: '镜头不存在' }
      runtime.selectedShotId = copy.id
      return broadcastState({ selectedShotId: copy.id, statusMessage: `已复制镜头：${copy.name}` })
    }

    case 'shot:update': {
      const updated = store.updateShot(p.shotId, p.patch || p)
      if (!updated) return { ok: false, error: '镜头不存在' }
      runtime.selectedShotId = updated.id
      if (store.getSettings().show3dPath) {
        void orchestrator.sync3dPath(runtime.selectedInstanceId, updated.id, 0).catch(() => {})
      }
      return broadcastState({ statusMessage: `镜头已更新：${updated.name}` })
    }

    case 'shot:delete': {
      store.deleteShot(p.shotId)
      if (runtime.selectedShotId === p.shotId) {
        runtime.selectedShotId = store.listShots()[0]?.id || null
      }
      return broadcastState({ statusMessage: '镜头已删除' })
    }

    case 'shot:import': {
      let imported
      try {
        imported = store.importShotJson(p.jsonText, p.projectId ?? runtime.selectedProjectId)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        return { ok: false, error: `导入失败：JSON 格式无效 (${errMsg})` }
      }
      if (!Array.isArray(imported) || imported.length === 0) {
        return { ok: false, error: '未在 JSON 中解析到有效的镜头数据' }
      }
      const firstId = imported[0]?.id || runtime.selectedShotId
      return broadcastState({
        selectedShotId: firstId,
        autoFitSpline: true,
        statusMessage: `已导入 ${imported.length} 个镜头`,
        toast: { tone: 'success', text: `已导入 ${imported.length} 个镜头` }
      })
    }

    case 'group:create': {
      const grp = store.createGroup({
        name: p.name,
        color: p.color,
        projectId: p.projectId ?? runtime.selectedProjectId
      })
      appendLog(`新建镜头分组：${grp.name}`)
      return broadcastState({
        statusMessage: `已新建分组：${grp.name}`,
        toast: { tone: 'success', text: `已新建分组「${grp.name}」` }
      })
    }

    case 'group:update': {
      const updated = store.updateGroup(p.groupId, p.patch || p)
      if (!updated) return { ok: false, error: '分组不存在' }
      return broadcastState({ statusMessage: `已更新分组：${updated.name}` })
    }

    case 'group:delete': {
      store.deleteGroup(p.groupId)
      return broadcastState({
        statusMessage: '分组已删除（原组内镜头保留至未分组）',
        toast: { tone: 'info', text: '分组已删除，镜头保留在未分组' }
      })
    }

    case 'group:moveShot': {
      const moved = store.moveShotToGroup(p.shotId, p.groupId || null, p.order ?? null)
      if (!moved) return { ok: false, error: '镜头不存在' }
      return broadcastState({ statusMessage: `已移动镜头「${moved.name}」` })
    }

    case 'group:previewSequence': {
      const res = await orchestrator.previewGroupSequence(p.instanceId || runtime.selectedInstanceId, p.groupId)
      await broadcastState({
        statusMessage: res.ok ? `整组序列预览中 (${res.shotCount} 镜头)` : res.error,
        toast: { tone: res.ok ? 'info' : 'error', text: res.ok ? `已启动整组连播预览 (${res.shotCount} 镜头)` : res.error }
      })
      return res
    }

    case 'shot:retime': {
      const res = orchestrator.retimeShot(p.shotId || runtime.selectedShotId, p.op, p.value)
      if (!res.ok) return res
      if (store.getSettings().show3dPath) {
        await orchestrator.sync3dPath(p.instanceId || runtime.selectedInstanceId, res.shot.id).catch(() => {})
      }
      return broadcastState({
        statusMessage: `已重定时镜头：${res.shot.name} (${res.shot.duration.toFixed(2)}s)`,
        toast: { tone: 'success', text: `已完成镜头重定时 (${res.shot.duration.toFixed(2)}s)` }
      })
    }

    case 'director:createOrbitHelix': {
      const res = await orchestrator.createOrbitHelixShot(p.instanceId || runtime.selectedInstanceId, {
        ...p,
        projectId: p.projectId ?? runtime.selectedProjectId
      })
      if (!res.ok) return res
      runtime.selectedShotId = res.shot.id
      return broadcastState({
        selectedShotId: res.shot.id,
        autoFitSpline: true,
        statusMessage: `已生成螺旋环绕镜头：${res.shot.name}`,
        toast: { tone: 'success', text: '已生成螺旋环绕 (Orbit Helix) 镜头' }
      })
    }

    case 'director:overwriteKeyframe': {
      const shotId = p.shotId || runtime.selectedShotId
      const res = await orchestrator.overwriteKeyframeFromGame(p.instanceId || runtime.selectedInstanceId, shotId, p.keyframeId)
      const stateMsg = await broadcastState({
        statusMessage: res.ok ? '已用当前游戏机位覆写关键帧' : res.error,
        toast: { tone: res.ok ? 'success' : 'error', text: res.ok ? '已覆写当前关键帧机位' : res.error }
      })
      return res.ok ? stateMsg : res
    }

    case 'director:jumpToKeyframe': {
      const shotId = p.shotId || runtime.selectedShotId
      const res = await orchestrator.jumpToKeyframe(p.instanceId || runtime.selectedInstanceId, shotId, p.keyframeId)
      await broadcastState({
        statusMessage: res.ok ? '游戏机位已对齐到该关键帧' : res.error,
        toast: { tone: res.ok ? 'info' : 'error', text: res.ok ? '已将游戏相机飞到此关键帧机位' : res.error }
      })
      return res
    }

    case 'director:pickLookAt': {
      const shotId = p.shotId || runtime.selectedShotId
      const res = await orchestrator.pickLookAtForKeyframe(p.instanceId || runtime.selectedInstanceId, shotId, p.keyframeId)
      const stateMsg = await broadcastState({
        statusMessage: res.ok ? '已拾取准星 Look-At 目标' : res.error,
        toast: { tone: res.ok ? 'success' : 'error', text: res.ok ? '已将准星目标写入 Look-At' : res.error }
      })
      return res.ok ? stateMsg : res
    }

    case 'director:toggle3dPath': {
      const shotId = p.shotId || runtime.selectedShotId
      const res = await orchestrator.set3dPathEnabled(
        p.instanceId || runtime.selectedInstanceId,
        shotId,
        Boolean(p.enabled),
        p.selectedKfIndex ?? 0
      )
      return broadcastState({
        statusMessage: p.enabled ? '已开启游戏内 3D 轨道可视化' : '已关闭游戏内 3D 轨道',
        toast: { tone: res.ok === false ? 'warning' : 'info', text: p.enabled ? '已开启游戏内 3D 路径与视锥' : '已隐藏游戏内 3D 路径' }
      })
    }

    case 'director:toggleGuides': {
      const res = await orchestrator.setGuidesEnabled(p.instanceId || runtime.selectedInstanceId, Boolean(p.enabled))
      return broadcastState({
        statusMessage: p.enabled ? '已开启构图参考线' : '已关闭构图参考线',
        toast: { tone: res.ok === false ? 'warning' : 'info', text: p.enabled ? '已开启三分法/2.39:1 构图安全框' : '已关闭构图参考线' }
      })
    }

    case 'keyframe:upsert': {
      const res = store.upsertKeyframe(p.shotId, p.keyframe)
      if (!res) return { ok: false, error: '镜头不存在' }
      if (res.shot?.id) runtime.selectedShotId = res.shot.id
      if (store.getSettings().show3dPath && res.shot?.id) {
        const kfIdx = Math.max(0, res.shot.keyframes.findIndex((k) => k.id === res.keyframe.id))
        void orchestrator.sync3dPath(runtime.selectedInstanceId, res.shot.id, kfIdx).catch(() => {})
      }
      return broadcastState({ statusMessage: `已保存关键帧 t=${res.keyframe.t.toFixed(2)}s` })
    }

    case 'keyframe:delete': {
      store.deleteKeyframe(p.shotId, p.keyframeId)
      if (p.shotId) runtime.selectedShotId = p.shotId
      if (store.getSettings().show3dPath && p.shotId) {
        void orchestrator.sync3dPath(runtime.selectedInstanceId, p.shotId, 0).catch(() => {})
      }
      return broadcastState({ statusMessage: '关键帧已删除' })
    }

    case 'cue:upsert': {
      const res = store.upsertCue(p.shotId, p.cue)
      if (!res) return { ok: false, error: '镜头不存在' }
      return broadcastState({ statusMessage: `已保存 Cue (${res.cue.type})` })
    }

    case 'cue:delete': {
      store.deleteCue(p.shotId, p.cueId)
      return broadcastState({ statusMessage: 'Cue 已删除' })
    }

    case 'overlay:upsert': {
      const res = store.upsertOverlay(p.shotId || runtime.selectedShotId, p.overlay || p)
      if (!res) return { ok: false, error: '镜头不存在' }
      return broadcastState({
        statusMessage: `已保存叠层：${res.overlay.name}`,
        toast: { tone: 'success', text: `已保存叠层「${res.overlay.name}」` }
      })
    }

    case 'overlay:delete': {
      store.deleteOverlay(p.shotId || runtime.selectedShotId, p.overlayId)
      return broadcastState({ statusMessage: '叠层已删除' })
    }

    case 'take:delete': {
      store.deleteTake(p.takeId)
      if (runtime.selectedTakeId === p.takeId) {
        runtime.selectedTakeId = store.listTakes(1)[0]?.id || null
      }
      return broadcastState({ statusMessage: 'Take 记录已删除' })
    }

    case 'director:captureKeyframe': {
      const shotId = p.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      const res = await orchestrator.captureKeyframe(p.instanceId || runtime.selectedInstanceId, shotId, p.t ?? null)
      const stateMsg = await broadcastState({
        statusMessage: res.ok ? '已捕获游戏内机位' : res.error,
        toast: { tone: res.ok ? 'success' : 'error', text: res.ok ? '已捕获当前游戏内机位' : res.error }
      })
      return res.ok ? stateMsg : res
    }

    case 'director:anchorShot': {
      const shotId = p.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      const res = await orchestrator.anchorShotToPlayer(p.instanceId || runtime.selectedInstanceId, shotId)
      const stateMsg = await broadcastState({
        statusMessage: res.ok ? '镜头已锚定到当前玩家位置' : res.error,
        toast: { tone: res.ok ? 'success' : 'error', text: res.ok ? '镜头已锚定至当前玩家位置' : res.error }
      })
      return res.ok ? stateMsg : res
    }

    case 'director:setFov': {
      const res = await orchestrator.setFov(p.instanceId || runtime.selectedInstanceId, p)
      return res.ok
        ? broadcastState({ statusMessage: `实时 FOV 已设为 ${Math.round(Number(p.fov) || 70)}°` })
        : res
    }

    case 'director:resetFov': {
      const res = await orchestrator.resetFov(p.instanceId || runtime.selectedInstanceId)
      return res.ok
        ? broadcastState({ statusMessage: 'FOV 已恢复默认', toast: { tone: 'info', text: '已重置游戏内 FOV' } })
        : res
    }

    case 'director:setOrthographic': {
      const res = await orchestrator.setOrthographic(p.instanceId || runtime.selectedInstanceId, p)
      return res.ok
        ? broadcastState({
            statusMessage: p.enabled === false ? '已切换回透视视图' : '已切换为长焦伪正交等轴测视图',
            toast: { tone: 'info', text: p.enabled === false ? '已恢复透视视图' : '已开启伪正交等轴测视图' }
          })
        : res
    }

    case 'director:createDollyZoom': {
      const res = await orchestrator.createDollyZoomShot(p.instanceId || runtime.selectedInstanceId, {
        ...p,
        projectId: p.projectId ?? runtime.selectedProjectId
      })
      if (!res.ok) return res
      runtime.selectedShotId = res.shot.id
      return broadcastState({
        selectedShotId: res.shot.id,
        statusMessage: `已生成滑动变焦镜头：${res.shot.name}`,
        toast: { tone: 'success', text: '已生成滑动变焦 (Dolly Zoom) 镜头' }
      })
    }

    case 'director:warmupShot': {
      const shotId = p.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      const res = await orchestrator.warmupShot(p.instanceId || runtime.selectedInstanceId, shotId, {
        duration: p.duration ?? store.getSettings().warmupDurationSec,
        keepLocked: Boolean(p.keepLocked ?? false)
      })
      const stateMsg = await broadcastState({
        statusMessage: res.ok ? '区块与视锥预热完成' : res.error,
        toast: { tone: res.ok ? 'success' : 'error', text: res.ok ? '区块与视锥预热完成，可立即流畅开录' : res.error }
      })
      return res.ok ? stateMsg : res
    }

    case 'director:loadShot': {
      const res = await orchestrator.loadShotToGame(p.instanceId || runtime.selectedInstanceId, p.shotId || runtime.selectedShotId)
      const stateMsg = await broadcastState({
        statusMessage: res.ok ? '镜头已推送至游戏' : res.error,
        toast: { tone: res.ok ? 'info' : 'error', text: res.ok ? '已同步镜头到游戏' : res.error }
      })
      return res.ok ? stateMsg : res
    }

    case 'director:preview': {
      const res = await orchestrator.previewShot(
        p.instanceId || runtime.selectedInstanceId,
        p.shotId || runtime.selectedShotId,
        p.startAt ?? 0,
        { leadInSec: p.leadInSec, autoFocus: p.autoFocus }
      )
      if (res.ok) {
        await broadcastState({
          statusMessage: `预览中 (start=${Number(res.startT || 0).toFixed(2)}s, leadIn=${Number(res.leadInSec || 0).toFixed(2)}s)`,
          previewStarted: {
            shotId: p.shotId || runtime.selectedShotId,
            startT: res.startT ?? 0,
            leadInSec: res.leadInSec ?? 0,
            duration: res.duration ?? 0,
            ts: Date.now()
          }
        })
      }
      return res
    }

    case 'director:seek': {
      return orchestrator.seekShot(
        p.instanceId || runtime.selectedInstanceId,
        p.shotId || runtime.selectedShotId,
        p.t ?? 0
      )
    }

    case 'director:runCue': {
      return orchestrator.runCueNow(p.instanceId || runtime.selectedInstanceId, p.cue)
    }

    case 'native:setTimeScale': {
      const inst = await bridge.resolveInstance(p.instanceId || runtime.selectedInstanceId)
      if (!inst) return { ok: false, error: '无活跃游戏实例' }
      return bridge.setNativeTimeScale(inst, p.scale ?? 1.0)
    }

    case 'recording:startTake':
    case 'hub:recordSelected': {
      if (p.overrides && typeof p.overrides === 'object' && Object.keys(p.overrides).length > 0) {
        const cleanOverrides = { ...p.overrides }
        delete cleanOverrides._silent
        store.updateSettings(cleanOverrides)
      }
      const shotId = p.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      return orchestrator.startTake({
        instanceId: p.instanceId || runtime.selectedInstanceId,
        shotId,
        viewId: viewId || 'cinema-studio',
        overrides: p.overrides || {}
      })
    }

    case 'recording:startBatch': {
      if (p.overrides && typeof p.overrides === 'object' && Object.keys(p.overrides).length > 0) {
        const cleanOverrides = { ...p.overrides }
        delete cleanOverrides._silent
        store.updateSettings(cleanOverrides)
      }
      return orchestrator.startBatch({
        instanceId: p.instanceId || runtime.selectedInstanceId,
        shotIds: p.shotIds || [],
        groupId: p.groupId || null,
        viewId: viewId || 'cinema-studio',
        overrides: p.overrides || {}
      })
    }

    case 'recording:stop':
    case 'hub:stop': {
      const res = await orchestrator.stopActive(p.instanceId || runtime.selectedInstanceId)
      await broadcastState({ statusMessage: '已停止当前操作', toast: { tone: 'info', text: '已停止预览/录制' } })
      return res
    }

    default:
      return { ok: true, action }
  }
}

/** Workbench MCP tool handler for `contributes.mcpTools` (exposed as `plugin_nemc_cinema_<toolName>`). */
export async function onMcpToolCall(toolName, args = {}) {
  const a = args && typeof args === 'object' ? args : {}
  switch (toolName) {
    case 'get_status': {
      await refreshEnvironment({ probeLive: true })
      return {
        ok: true,
        health: runtime.health,
        instances: runtime.instances,
        job: orchestrator.getJobSnapshot(),
        shotCount: store.listShots().length,
        takeCount: store.listTakes(200).length,
        takesDir: store.takesDir
      }
    }
    case 'list_shots': {
      const reloaded = store.reloadShotsIfChanged()
      if (reloaded) {
        appendLog('MCP list_shots 检测到 shots.json 外部变更，已自动热重载并推送界面')
        await pushStudioState({ statusMessage: '已从磁盘热重载镜头库' })
      }
      let shots = store.listShots(a.projectId || null)
      if (a.groupId) shots = shots.filter((s) => s.groupId === a.groupId)
      if (a.tag) shots = shots.filter((s) => Array.isArray(s.tags) && s.tags.includes(a.tag))
      return { ok: true, shots, groups: store.listGroups(a.projectId || null), reloaded }
    }
    case 'list_groups': {
      store.reloadShotsIfChanged()
      return { ok: true, groups: store.listGroups(a.projectId || null) }
    }
    case 'save_group': {
      store.reloadShotsIfChanged()
      const saved = store.saveGroup({
        ...(a.id ? { id: a.id } : {}),
        name: a.name,
        color: a.color,
        projectId: a.projectId ?? runtime.selectedProjectId,
        order: a.order
      })
      appendLog(`MCP 保存镜头分组「${saved.name}」(${saved.id})`)
      await pushStudioState({
        statusMessage: `已同步分组：${saved.name}`,
        toast: { tone: 'success', text: `已同步分组「${saved.name}」` }
      })
      return { ok: true, group: saved }
    }
    case 'delete_group': {
      store.reloadShotsIfChanged()
      const groupId = typeof a.groupId === 'string' ? a.groupId.trim() : ''
      if (!groupId) return { ok: false, error: '必须提供要删除的 groupId' }
      const deleted = store.deleteGroup(groupId)
      if (!deleted) return { ok: false, error: `找不到分组：${groupId}` }
      await pushStudioState({
        statusMessage: '已从 MCP 删除镜头分组',
        toast: { tone: 'info', text: '已删除镜头分组（镜头已移至未分组）' }
      })
      return { ok: true, deleted, groupId }
    }
    case 'toggle_3d_path': {
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      const res = await orchestrator.set3dPathEnabled(
        a.instanceId || runtime.selectedInstanceId,
        shotId,
        a.enabled !== false,
        a.selectedKfIndex ?? 0
      )
      await pushStudioState({
        statusMessage: a.enabled !== false ? '已从 MCP 开启游戏内 3D 轨道' : '已从 MCP 隐藏游戏内 3D 轨道'
      })
      return res
    }
    case 'focus_keyframe': {
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      if (!shotId) return { ok: false, error: '未提供或未找到可用镜头 ID' }
      const shot = store.getShot(shotId)
      if (!shot) return { ok: false, error: `找不到镜头：${shotId}` }
      let kfId = a.keyframeId
      if (!kfId && Number.isFinite(Number(a.keyframeIndex))) {
        const idx = Math.max(0, Math.min(shot.keyframes.length - 1, Math.round(Number(a.keyframeIndex))))
        kfId = shot.keyframes[idx]?.id
      }
      if (!kfId) kfId = shot.keyframes[0]?.id
      if (!kfId) return { ok: false, error: '镜头没有关键帧' }
      const res = await orchestrator.jumpToKeyframe(a.instanceId || runtime.selectedInstanceId, shotId, kfId)
      return res
    }
    case 'save_shot': {
      store.reloadShotsIfChanged()
      if (!Array.isArray(a.keyframes) || a.keyframes.length === 0) {
        return { ok: false, error: 'keyframes 必须为至少包含 1 个关键帧的非空数组' }
      }
      const requestedId = typeof a.id === 'string' && a.id.trim() ? a.id.trim() : null
      const existed = Boolean(requestedId && store.getShot(requestedId))
      const saved = store.saveShot({
        ...(requestedId ? { id: requestedId } : {}),
        name: a.name,
        description: a.description,
        notes: a.notes,
        projectId: a.projectId,
        groupId: a.groupId,
        order: a.order,
        tags: a.tags,
        interpolation: a.interpolation,
        constantSpeed: a.constantSpeed,
        keyframes: a.keyframes,
        cues: a.cues,
        overlays: a.overlays
      })
      const selectInUi = a.selectInUi !== false
      if (selectInUi) {
        runtime.selectedShotId = saved.id
      }
      let pushedToGame = false
      if (a.pushToGame !== false) {
        const inst = await bridge.resolveInstance(a.instanceId || runtime.selectedInstanceId)
        if (inst) {
          const loadRes = await orchestrator.loadShotToGame(inst.instanceId, saved.id).catch(() => ({ ok: false }))
          pushedToGame = Boolean(loadRes?.ok)
          if (store.getSettings().show3dPath) {
            void orchestrator.sync3dPath(inst.instanceId, saved.id, 0).catch(() => {})
          }
        }
      }
      appendLog(`MCP ${existed ? '更新' : '新建'}镜头「${saved.name}」(${saved.id}, ${saved.keyframes.length} 帧)`)
      await pushStudioState({
        selectedShotId: selectInUi ? saved.id : undefined,
        autoFitSpline: true,
        statusMessage: `已从 MCP 实时同步镜头：${saved.name}`,
        toast: { tone: 'success', text: `已从 MCP 实时同步镜头：${saved.name}` }
      })
      return {
        ok: true,
        created: !existed,
        shot: saved,
        selectedInUi: selectInUi,
        pushedToGame
      }
    }
    case 'save_overlay': {
      store.reloadShotsIfChanged()
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      if (!shotId) return { ok: false, error: '未提供或未找到可用镜头 ID' }
      if (!a.overlay || typeof a.overlay !== 'object' || Array.isArray(a.overlay)) {
        return { ok: false, error: 'overlay 参数必须为有效的对象' }
      }
      const res = store.upsertOverlay(shotId, a.overlay)
      if (!res) return { ok: false, error: `找不到镜头：${shotId}` }
      appendLog(`MCP 保存叠层「${res.overlay.name}」至镜头 ${shotId}`)
      await pushStudioState({
        selectedShotId: shotId,
        statusMessage: `已从 MCP 同步叠层：${res.overlay.name}`,
        toast: { tone: 'success', text: `已同步叠层「${res.overlay.name}」` }
      })
      return { ok: true, shotId, overlay: res.overlay }
    }
    case 'delete_overlay': {
      store.reloadShotsIfChanged()
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      const overlayId = typeof a.overlayId === 'string' ? a.overlayId.trim() : ''
      if (!shotId || !overlayId) return { ok: false, error: '必须提供 shotId 与 overlayId' }
      const updated = store.deleteOverlay(shotId, overlayId)
      if (!updated) return { ok: false, error: `找不到镜头：${shotId}` }
      await pushStudioState({
        selectedShotId: shotId,
        statusMessage: '已从 MCP 删除叠层'
      })
      return { ok: true, shotId, overlayId, remaining: (updated.overlays || []).length }
    }
    case 'delete_shot': {
      store.reloadShotsIfChanged()
      const shotId = typeof a.shotId === 'string' ? a.shotId.trim() : ''
      if (!shotId) return { ok: false, error: '必须提供要删除的 shotId' }
      const target = store.getShot(shotId)
      if (!target) return { ok: false, error: `找不到镜头：${shotId}` }
      if (target.isPreset && a.force !== true) {
        return { ok: false, error: `镜头「${target.name}」为内置预设，如需强制删除请传入 force: true` }
      }
      const deleted = store.deleteShot(shotId)
      if (runtime.selectedShotId === shotId) {
        runtime.selectedShotId = store.listShots()[0]?.id || null
      }
      appendLog(`MCP 删除镜头「${target.name}」(${shotId})`)
      await pushStudioState({
        selectedShotId: runtime.selectedShotId,
        statusMessage: `已从 MCP 删除镜头：${target.name}`,
        toast: { tone: 'info', text: `已从 MCP 删除镜头：${target.name}` }
      })
      return {
        ok: true,
        deleted,
        shotId,
        shotName: target.name,
        selectedShotId: runtime.selectedShotId
      }
    }
    case 'capture_keyframe': {
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      if (!shotId) return { ok: false, error: '未提供或未找到可用镜头 ID' }
      const res = await orchestrator.captureKeyframe(a.instanceId || runtime.selectedInstanceId, shotId, a.t ?? null)
      if (res.ok) {
        runtime.selectedShotId = shotId
        await pushStudioState({
          selectedShotId: shotId,
          statusMessage: `已从 MCP 捕获机位至 t=${res.keyframe.t.toFixed(2)}s`,
          toast: { tone: 'success', text: `已从 MCP 捕获机位至 t=${res.keyframe.t.toFixed(2)}s` }
        })
      }
      return res
    }
    case 'anchor_shot_to_player': {
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      if (!shotId) return { ok: false, error: '未提供或未找到可用镜头 ID' }
      const res = await orchestrator.anchorShotToPlayer(a.instanceId || runtime.selectedInstanceId, shotId)
      if (res.ok) {
        runtime.selectedShotId = shotId
        await pushStudioState({
          selectedShotId: shotId,
          autoFitSpline: true,
          statusMessage: `已将镜头「${res.shot.name}」锚定到玩家位置`,
          toast: { tone: 'success', text: `已从 MCP 锚定镜头：${res.shot.name}` }
        })
      }
      return res
    }
    case 'set_camera_lens': {
      const instId = a.instanceId || runtime.selectedInstanceId
      if (a.resetFov) {
        const res = await orchestrator.resetFov(instId)
        if (res.ok) {
          await pushStudioState({
            statusMessage: '已从 MCP 重置摄影机 FOV',
            toast: { tone: 'info', text: '已从 MCP 重置摄影机 FOV' }
          })
        }
        return res
      }
      if (typeof a.orthographic === 'boolean') {
        const res = await orchestrator.setOrthographic(instId, {
          enabled: a.orthographic,
          preset: a.orthoPreset,
          distance: a.distance,
          fov: a.fov ?? 30,
          yaw: a.yaw,
          pitch: a.pitch
        })
        if (res.ok) {
          const text = a.orthographic ? '已从 MCP 开启伪正交等轴测视图' : '已从 MCP 恢复常规透视视图'
          await pushStudioState({
            statusMessage: text,
            toast: { tone: 'info', text }
          })
        }
        return res
      }
      if (Number.isFinite(Number(a.fov))) {
        const res = await orchestrator.setFov(instId, {
          fov: Number(a.fov),
          duration: Number(a.duration ?? 0),
          easing: a.easing || 'smoothstep'
        })
        if (res.ok) {
          const text = `已从 MCP 调节摄影机 FOV 至 ${Math.round(Number(a.fov))}°`
          await pushStudioState({
            statusMessage: text,
            toast: { tone: 'info', text }
          })
        }
        return res
      }
      return bridge.directorGetFov((await bridge.resolveInstance(instId))?.instanceId)
    }
    case 'set_capture_backend': {
      const backend = ['auto', 'd3d12', 'd3d11', 'opengl'].includes(a.backend) ? a.backend : 'auto'
      store.updateSettings({ captureBackend: backend })
      runtime.health.preferredBackend = backend
      const inst = await bridge.resolveInstance(a.instanceId || runtime.selectedInstanceId)
      if (!inst) {
        await pushStudioState({
          statusMessage: `已保存捕获后端偏好：${backend}`,
          toast: { tone: 'info', text: `捕获后端已设为 ${backend}（下次启动生效）` }
        })
        return { ok: true, backend, appliedLive: false, message: '已保存偏好，将在下次游戏启动时生效' }
      }
      const res = await bridge.setNativeCaptureBackend(inst, backend)
      await refreshEnvironment({ probeLive: true })
      await pushStudioState({
        statusMessage: `捕获后端已切换为：${backend}`,
        toast: { tone: res.ok === false ? 'error' : 'success', text: `捕获后端已切换为：${backend}` }
      })
      return { ...res, backend, appliedLive: true }
    }
    case 'warmup_shot': {
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      if (!shotId) return { ok: false, error: '未提供或未找到可用镜头 ID' }
      const res = await orchestrator.warmupShot(a.instanceId || runtime.selectedInstanceId, shotId, {
        duration: a.duration ?? a.warmupSec,
        samples: a.samples,
        sweepFov: a.sweepFov,
        keepLocked: a.keepLocked
      })
      if (res.ok) {
        runtime.selectedShotId = shotId
        await pushStudioState({
          selectedShotId: shotId,
          statusMessage: `区块与视锥预热完成 (${Number(res.duration || 0).toFixed(1)}s)`,
          toast: { tone: 'success', text: '已从 MCP 完成镜头区块与视锥预热' }
        })
      }
      return res
    }
    case 'preview_shot': {
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      if (!shotId) return { ok: false, error: '未提供或未找到可用镜头 ID' }
      const res = await orchestrator.previewShot(a.instanceId || runtime.selectedInstanceId, shotId, a.startAt ?? 0)
      if (res.ok) {
        runtime.selectedShotId = shotId
        await pushStudioState({
          selectedShotId: shotId,
          statusMessage: '已从 MCP 启动游戏内实时预览',
          toast: { tone: 'info', text: '已从 MCP 启动游戏内实时预览' },
          previewStarted: {
            shotId,
            startT: res.startT ?? 0,
            leadInSec: res.leadInSec ?? 0,
            duration: res.duration ?? 0,
            ts: Date.now()
          }
        })
      }
      return res
    }
    case 'record_shot': {
      const shotId = a.shotId || runtime.selectedShotId || store.listShots()[0]?.id
      if (!shotId) return { ok: false, error: '未提供或未找到可用镜头 ID' }
      runtime.selectedShotId = shotId
      const overrides = {}
      for (const [k, v] of Object.entries({
        mode: a.mode,
        fps: a.fps,
        timeScale: a.timeScale,
        codec: a.codec,
        resolution: a.resolution,
        letterboxAspect: a.letterboxAspect,
        captureBackend: a.captureBackend,
        capturePipeline: a.capturePipeline,
        fastStop: a.fastStop,
        warmupChunks: a.warmupChunks,
        warmupSec: a.warmupSec,
        exactFrameStop: a.exactFrameStop,
        watchdogMs: a.watchdogMs,
        recordAudio: a.recordAudio,
        audioProcessOnly: a.audioProcessOnly,
        audioExportMode: a.audioExportMode,
        bgmPath: a.bgmPath,
        bgmGainDb: a.bgmGainDb,
        exportCleanPlate: a.exportCleanPlate
      })) {
        if (v !== undefined) overrides[k] = v
      }
      const res = await orchestrator.startTake({
        instanceId: a.instanceId || runtime.selectedInstanceId,
        shotId,
        viewId: 'cinema-studio',
        overrides
      })
      if (!res.ok) {
        const failMsg = `MCP 录制未完成：${res.error || '已取消'}`
        await pushStudioState({
          selectedShotId: shotId,
          statusMessage: failMsg,
          toast: { tone: 'error', text: failMsg }
        })
      }
      return res
    }
    case 'stop_recording': {
      const res = await orchestrator.stopActive(a.instanceId || runtime.selectedInstanceId)
      await pushStudioState({
        statusMessage: '已从 MCP 停止当前预览/录制',
        toast: { tone: 'info', text: '已从 MCP 停止当前预览/录制' }
      })
      return res
    }
    default:
      return { ok: false, error: `未知的 MCP 工具：${toolName}` }
  }
}
