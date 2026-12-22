import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const CHECK_ONLY = process.argv.includes('--check-only')
const SYNC_DLL_HASH = process.argv.includes('--sync-dll-hash')

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SHA256_RE = /^[a-f0-9]{64}$/
const VALID_TIERS = new Set(['declarative', 'worker', 'sidecar'])
const VALID_VIEW_SLOTS = new Set([
  'plugins-hub',
  'project-tab',
  'tool-window',
  'editor-dock',
  'editor-domain',
  'sidebar-page'
])
const VALID_VIEW_RENDERERS = new Set(['declarative', 'iframe'])
const VALID_PACK_KINDS = new Set(['behavior', 'resource'])
const VALID_MCP_RISKS = new Set(['read', 'local', 'write'])

const EXCLUDED_TOP = new Set(['.git', '.github', '.idea', '.vscode', 'dist', 'node_modules', 'examples', 'scripts', 'tests', 'types'])
const EXCLUDED_NAMES = new Set(['.DS_Store', 'Thumbs.db', '__pycache__', '.gitignore'])
const EXCLUDED_EXTS = new Set([
  '.obj',
  '.pdb',
  '.ilk',
  '.exp',
  '.lib',
  '.pyc',
  '.pyo',
  '.log',
  '.tmp',
  '.tlog',
  '.idb',
  '.pch'
])

function isSafeRelPath(val) {
  return (
    typeof val === 'string' &&
    val.trim().length > 0 &&
    !val.startsWith('/') &&
    !val.includes('\\') &&
    !/^[A-Za-z]:/.test(val) &&
    val !== '.' &&
    val !== './' &&
    !val.split('/').includes('..')
  )
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function shouldExcludeRelPath(rel, isDir) {
  const parts = rel.split('/')
  const top = parts[0]
  if (EXCLUDED_TOP.has(top)) return true
  if (parts.some((seg) => EXCLUDED_NAMES.has(seg))) return true

  // Exclude C++ build/source/test trees under native/, keeping only native/win-x64/*.dll (+ optional plugin.json)
  if (top === 'native') {
    if (isDir) {
      if (rel !== 'native' && rel !== 'native/win-x64' && !rel.startsWith('native/win-x64/')) {
        return true
      }
    } else {
      if (rel.startsWith('native/win-x64/')) {
        const lower = rel.toLowerCase()
        const keep = lower.endsWith('.dll') || lower === 'native/win-x64/plugin.json'
        if (!keep) return true
      } else {
        return true
      }
    }
  }

  // Exclude pack unit test suites & Python caches
  if (rel === 'packs/tests' || rel.startsWith('packs/tests/')) return true

  if (!isDir) {
    const ext = extname(rel).toLowerCase()
    if (EXCLUDED_EXTS.has(ext)) return true
  }
  return false
}

function syncMcdkDllHashes(manifest) {
  const mcdk = manifest?.contributes?.mcdk
  if (!mcdk || typeof mcdk !== 'object') return false
  let changed = false

  if (isSafeRelPath(mcdk.dllPath)) {
    const full = join(ROOT, mcdk.dllPath)
    if (existsSync(full)) {
      const hash = sha256File(full)
      if (mcdk.sha256 !== hash) {
        mcdk.sha256 = hash
        changed = true
      }
    }
  }

  if (Array.isArray(mcdk.variants)) {
    for (const v of mcdk.variants) {
      if (v && isSafeRelPath(v.dllPath)) {
        const full = join(ROOT, v.dllPath)
        if (existsSync(full)) {
          const hash = sha256File(full)
          if (v.sha256 !== hash) {
            v.sha256 = hash
            changed = true
          }
        }
      }
    }
  }
  return changed
}

function validateManifest(manifest) {
  const errors = []
  if (!manifest || typeof manifest !== 'object') {
    return ['plugin.json 必须是 JSON 对象']
  }
  if (manifest.schemaVersion !== 1) errors.push('schemaVersion 必须为 1')
  if (typeof manifest.id !== 'string' || !PLUGIN_ID_RE.test(manifest.id)) {
    errors.push('id 必须为 3-64 位 kebab-case 标识')
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0 || manifest.name.length > 64) {
    errors.push('name 必须为 1-64 字符的非空字符串')
  }
  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    errors.push('version 必须为合法 SemVer（如 0.2.0）')
  }
  if (!VALID_TIERS.has(manifest.tier)) {
    errors.push('tier 必须为 declarative、worker 或 sidecar')
  }
  if (!manifest.engines || typeof manifest.engines.pluginApi !== 'string' || !manifest.engines.pluginApi) {
    errors.push('engines.pluginApi 不能为空')
  }
  if (manifest.icon?.path !== undefined) {
    if (!isSafeRelPath(manifest.icon.path)) errors.push('icon.path 必须为安全相对路径')
    else if (!existsSync(join(ROOT, manifest.icon.path))) errors.push(`找不到图标文件：${manifest.icon.path}`)
  }
  if (manifest.tier === 'worker' || manifest.tier === 'sidecar') {
    if (!isSafeRelPath(manifest.main)) {
      errors.push('worker/sidecar 插件必须指定合法相对路径 main')
    } else if (!existsSync(join(ROOT, manifest.main))) {
      errors.push(`找不到入口文件：${manifest.main}`)
    }
  }
  if (!Array.isArray(manifest.activationEvents)) {
    errors.push('activationEvents 必须为数组')
  }
  if (!Array.isArray(manifest.permissions)) {
    errors.push('permissions 必须为数组')
  }

  const views = manifest.contributes?.views
  if (Array.isArray(views)) {
    views.forEach((view, idx) => {
      const prefix = `contributes.views[${idx}]`
      if (!view || typeof view !== 'object' || !view.id || !view.title) {
        errors.push(`${prefix} 必须包含 id 与 title`)
        return
      }
      if (!VALID_VIEW_SLOTS.has(view.slot)) errors.push(`${prefix}.slot 取值非法`)
      if (!VALID_VIEW_RENDERERS.has(view.renderer)) errors.push(`${prefix}.renderer 取值非法`)
      if (view.order !== undefined && !Number.isFinite(view.order)) {
        errors.push(`${prefix}.order 必须为有限数字`)
      }
      if (view.icon !== undefined) {
        if (!isSafeRelPath(view.icon)) errors.push(`${prefix}.icon 必须为安全相对路径`)
        else if (!existsSync(join(ROOT, view.icon))) errors.push(`${prefix}.icon 文件不存在：${view.icon}`)
      }
      if (view.renderer === 'iframe') {
        if (!isSafeRelPath(view.entry)) {
          errors.push(`${prefix}.entry 在 iframe 模式下必须为安全相对路径`)
        } else if (!existsSync(join(ROOT, view.entry))) {
          errors.push(`${prefix}.entry 文件不存在：${view.entry}`)
        }
      }
    })
  }

  const mem = manifest.resources?.memoryMb
  if (mem !== undefined && (!Number.isInteger(mem) || mem < 64 || mem > 256)) {
    errors.push('resources.memoryMb 必须为 64..256 的整数')
  }

  const packs = manifest.contributes?.packs
  if (Array.isArray(packs)) {
    packs.forEach((pack, idx) => {
      const prefix = `contributes.packs[${idx}]`
      if (!pack || typeof pack !== 'object' || !pack.id) {
        errors.push(`${prefix} 必须包含 id`)
        return
      }
      if (!VALID_PACK_KINDS.has(pack.kind)) errors.push(`${prefix}.kind 必须为 behavior 或 resource`)
      if (!isSafeRelPath(pack.path)) {
        errors.push(`${prefix}.path 必须为安全相对路径`)
      } else if (!existsSync(join(ROOT, pack.path))) {
        errors.push(`${prefix}.path 目录不存在：${pack.path}`)
      }
    })
  }

  const mcdk = manifest.contributes?.mcdk
  if (mcdk !== undefined) {
    if (!mcdk || typeof mcdk !== 'object' || !mcdk.id) {
      errors.push('contributes.mcdk 必须包含非空 id')
    } else {
      if (mcdk.injectionMode !== 'config') {
        errors.push('contributes.mcdk.injectionMode 必须为 "config"')
      }
      if (mcdk.dllPath !== undefined) {
        if (!isSafeRelPath(mcdk.dllPath) || !mcdk.dllPath.toLowerCase().endsWith('.dll')) {
          errors.push('contributes.mcdk.dllPath 必须指向安全的相对 .dll 文件路径')
        } else {
          const fullDll = join(ROOT, mcdk.dllPath)
          if (!existsSync(fullDll)) {
            errors.push(`找不到 MCDK 宿主 DLL：${mcdk.dllPath}`)
          } else {
            const companionHook = join(dirname(fullDll), 'nemc_cinema_hook.dll')
            if (!existsSync(companionHook)) {
              errors.push(`找不到配套原生 Hook DLL：${relative(ROOT, companionHook).replace(/\\/g, '/')}`)
            }
          }
          if (mcdk.sha256 !== undefined) {
            if (typeof mcdk.sha256 !== 'string' || !SHA256_RE.test(mcdk.sha256)) {
              errors.push('contributes.mcdk.sha256 必须为 64 位小写十六进制字符串')
            } else if (existsSync(fullDll)) {
              const actual = sha256File(fullDll)
              if (actual !== mcdk.sha256) {
                errors.push(`contributes.mcdk.sha256 与 DLL 实际哈希不匹配（期望 ${actual}）`)
              }
            }
          }
        }
      }
      if (Array.isArray(mcdk.variants)) {
        mcdk.variants.forEach((variant, vIdx) => {
          const vp = `contributes.mcdk.variants[${vIdx}]`
          if (!variant || typeof variant !== 'object' || !variant.dllPath) {
            errors.push(`${vp} 必须包含 dllPath`)
            return
          }
          if (!isSafeRelPath(variant.dllPath) || !variant.dllPath.toLowerCase().endsWith('.dll')) {
            errors.push(`${vp}.dllPath 必须指向安全的相对 .dll 文件路径`)
            return
          }
          const fullVarDll = join(ROOT, variant.dllPath)
          if (!existsSync(fullVarDll)) {
            errors.push(`找不到 MCDK 变体 DLL：${variant.dllPath}`)
          } else if (variant.sha256 !== undefined) {
            if (typeof variant.sha256 !== 'string' || !SHA256_RE.test(variant.sha256)) {
              errors.push(`${vp}.sha256 必须为 64 位小写十六进制字符串`)
            } else {
              const actualVar = sha256File(fullVarDll)
              if (actualVar !== variant.sha256) {
                errors.push(`${vp}.sha256 与 DLL 实际哈希不匹配（期望 ${actualVar}）`)
              }
            }
          }
        })
      }
    }
  }

  const mcpTools = manifest.contributes?.mcpTools
  if (Array.isArray(mcpTools)) {
    mcpTools.forEach((tool, idx) => {
      const prefix = `contributes.mcpTools[${idx}]`
      if (!tool || typeof tool !== 'object' || !tool.name || !tool.description) {
        errors.push(`${prefix} 必须包含 name 与 description`)
        return
      }
      if (!VALID_MCP_RISKS.has(tool.risk)) errors.push(`${prefix}.risk 必须为 read、local 或 write`)
      if (!tool.inputSchema || tool.inputSchema.type !== 'object') {
        errors.push(`${prefix}.inputSchema.type 必须为 "object"`)
      }
    })
  }

  return errors
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

function toDosTimeDate(date) {
  const year = Math.max(1980, date.getFullYear())
  const dosTime =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    ((date.getSeconds() >> 1) & 0x1f)
  const dosDate =
    (((year - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f)
  return { dosTime, dosDate }
}

function collectFiles(dir, files = []) {
  const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const item of items) {
    if (EXCLUDED_NAMES.has(item.name)) continue
    const full = join(dir, item.name)
    const rel = relative(ROOT, full).replace(/\\/g, '/')
    if (shouldExcludeRelPath(rel, item.isDirectory())) continue
    if (item.isDirectory()) {
      collectFiles(full, files)
    } else if (item.isFile()) {
      files.push({ full, rel })
    }
  }
  return files
}

function buildZip(fileEntries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const entry of fileEntries) {
    const raw = readFileSync(entry.full)
    const st = statSync(entry.full)
    const { dosTime, dosDate } = toDosTimeDate(st.mtime)
    const nameBuf = Buffer.from(entry.rel, 'utf8')
    const crc = crc32(raw)

    let method = 0
    let payload = raw
    if (raw.length > 0) {
      const deflated = deflateRawSync(raw, { level: 9 })
      if (deflated.length < raw.length) {
        method = 8
        payload = deflated
      }
    }

    const localHeader = Buffer.alloc(30)
    localHeader.writeUInt32LE(0x04034b50, 0)
    localHeader.writeUInt16LE(20, 4)
    localHeader.writeUInt16LE(0x0800, 6)
    localHeader.writeUInt16LE(method, 8)
    localHeader.writeUInt16LE(dosTime, 10)
    localHeader.writeUInt16LE(dosDate, 12)
    localHeader.writeUInt32LE(crc, 14)
    localHeader.writeUInt32LE(payload.length, 18)
    localHeader.writeUInt32LE(raw.length, 22)
    localHeader.writeUInt16LE(nameBuf.length, 26)
    localHeader.writeUInt16LE(0, 28)

    localParts.push(localHeader, nameBuf, payload)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(0x0800, 8)
    centralHeader.writeUInt16LE(method, 10)
    centralHeader.writeUInt16LE(dosTime, 12)
    centralHeader.writeUInt16LE(dosDate, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(payload.length, 20)
    centralHeader.writeUInt32LE(raw.length, 24)
    centralHeader.writeUInt16LE(nameBuf.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)

    centralParts.push(centralHeader, nameBuf)
    offset += localHeader.length + nameBuf.length + payload.length
  }

  const centralBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(fileEntries.length, 8)
  eocd.writeUInt16LE(fileEntries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, centralBuf, eocd])
}

const manifestPath = join(ROOT, 'plugin.json')
if (!existsSync(manifestPath)) {
  console.error('错误：找不到 plugin.json')
  process.exit(1)
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))

// Automatically sync MCDK DLL SHA256 into plugin.json when packing or when --sync-dll-hash is set
if (!CHECK_ONLY || SYNC_DLL_HASH) {
  if (syncMcdkDllHashes(manifest)) {
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    console.log(`已同步 native DLL SHA256 到 plugin.json：${manifest.contributes.mcdk.sha256}`)
  }
}

const issues = validateManifest(manifest)
if (issues.length > 0) {
  console.error('plugin.json 校验失败：')
  for (const issue of issues) console.error(`  - ${issue}`)
  process.exit(1)
}

console.log(`plugin.json 校验通过：${manifest.id}@${manifest.version} (${manifest.tier})`)
if (CHECK_ONLY) process.exit(0)

const distDir = join(ROOT, 'dist')
mkdirSync(distDir, { recursive: true })

const files = collectFiles(ROOT)
const archiveName = `${manifest.id}-${manifest.version}.nwplugin`
const archivePath = join(distDir, archiveName)
const zipBuf = buildZip(files)
writeFileSync(archivePath, zipBuf)

const sha256 = createHash('sha256').update(zipBuf).digest('hex')
const shaPath = join(distDir, `${archiveName}.sha256`)
writeFileSync(shaPath, `${sha256}  ${archiveName}\n`, 'utf8')

console.log(`已生成：dist/${archiveName} (${zipBuf.length} bytes, ${files.length} 个文件)`)
console.log(`SHA256：${sha256}`)
