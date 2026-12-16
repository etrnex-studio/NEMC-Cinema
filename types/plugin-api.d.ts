/** NEMC Dev Workbench 插件契约参考类型定义（供 IDE 智能提示与结构核对）。 */

export type PluginTier = 'declarative' | 'worker' | 'sidecar'

export type PluginPermission =
  | 'testing:packs'
  | 'testing:mcdk-dll'
  | 'testing:mcdk-bridge'
  | 'testing:mcdk-execute'
  | 'testing:window-style'
  | 'testing:options-txt'
  | 'sidecar:spawn'
  | 'network:github'
  | 'network:http'
  | 'fs:project-read'
  | 'fs:data'
  | 'mcp:tools'
  | 'editor:slots'
  | 'ui:webview'

export type PluginViewSlot =
  | 'plugins-hub'
  | 'project-tab'
  | 'tool-window'
  | 'editor-dock'
  | 'editor-domain'
  | 'sidebar-page'

export type PluginViewRenderer = 'declarative' | 'iframe'
export type PluginEditorDockSlot = 'leftTop' | 'leftBottom' | 'bottom' | 'right'

export type PluginActivationEvent =
  | 'onStartup'
  | 'onProjectOpen'
  | 'onBeforeTestLaunch'
  | `onCommand:${string}`
  | `onView:${string}`
  | `onMcpTool:${string}`
  | `onEditorDomain:${string}`

export interface PluginViewContribution {
  readonly id: string
  readonly title: string
  readonly slot: PluginViewSlot
  readonly renderer: PluginViewRenderer
  readonly entry?: string
  readonly schema?: DeclarativeNode
  readonly schemaPath?: string
  readonly preferredSize?: { readonly width: number; readonly height: number }
  readonly dockSlot?: PluginEditorDockSlot
  readonly order?: number
  readonly icon?: string
}

export interface ProjectSnapshot {
  readonly id: string
  readonly name: string
  readonly kind: string
  readonly dir: string
  readonly behaviorPackDirs: readonly string[]
  readonly resourcePackDirs: readonly string[]
  readonly worldDir: string | null
  readonly version?: string
  readonly packKinds?: readonly ('behavior' | 'resource')[]
  readonly coverPreset?: number
  readonly iconUrl?: string
  readonly health?: string
}

export type PluginProjectAssetCategory =
  | 'textures'
  | 'models'
  | 'animations'
  | 'ui'
  | 'entities'
  | 'items'
  | 'blocks'
  | 'scripts'
  | 'packs'
  | 'other'

export interface ProjectAssetFilter {
  readonly categories?: readonly PluginProjectAssetCategory[]
  readonly packKinds?: readonly ('behavior' | 'resource' | 'project')[]
  readonly query?: string
  readonly limit?: number
  readonly offset?: number
}

export interface PluginProjectAssetEntry {
  readonly relativePath: string
  readonly dir: string
  readonly name: string
  readonly ext: string
  readonly category: PluginProjectAssetCategory
  readonly packKind: 'behavior' | 'resource' | 'project'
  readonly packName: string
  readonly sizeBytes?: number
}

export interface PluginProjectsApi {
  getSnapshot(projectId: string): Promise<ProjectSnapshot | null>
  list(): Promise<readonly ProjectSnapshot[]>
  listAssets(
    projectId: string,
    filter?: ProjectAssetFilter
  ): Promise<readonly PluginProjectAssetEntry[]>
  resolveAssetMedia(projectId: string, relativePath: string): Promise<string | null>
}

export type DeclarativeGap = 'sm' | 'md' | 'lg'
export type DeclarativeTone = 'default' | 'info' | 'success' | 'warning' | 'error'
export type DeclarativeScalar = string | number | boolean | null

export interface DeclarativeColumnNode {
  readonly type: 'column'
  readonly id?: string
  readonly gap?: DeclarativeGap
  readonly children: readonly DeclarativeNode[]
}

export interface DeclarativeRowNode {
  readonly type: 'row'
  readonly id?: string
  readonly gap?: DeclarativeGap
  readonly align?: 'start' | 'center' | 'end' | 'stretch'
  readonly wrap?: boolean
  readonly children: readonly DeclarativeNode[]
}

export interface DeclarativeCardNode {
  readonly type: 'card'
  readonly id?: string
  readonly title?: string
  readonly subtitle?: string
  readonly children: readonly DeclarativeNode[]
}

export interface DeclarativeAlertNode {
  readonly type: 'alert'
  readonly id?: string
  readonly variant: 'info' | 'success' | 'warning' | 'error'
  readonly title?: string
  readonly message: string
}

export interface DeclarativeStatNode {
  readonly type: 'stat'
  readonly id?: string
  readonly label: string
  readonly value: string | number
  readonly hint?: string
  readonly tone?: 'default' | 'success' | 'warning' | 'error'
}

export interface DeclarativeInfoRowsNode {
  readonly type: 'infoRows'
  readonly id?: string
  readonly items: readonly { readonly label: string; readonly value: string; readonly mono?: boolean }[]
}

export interface DeclarativeProgressNode {
  readonly type: 'progress'
  readonly id?: string
  readonly label?: string
  readonly percent: number
  readonly status?: 'default' | 'success' | 'warning' | 'error'
  readonly detail?: string
}

export interface DeclarativeTableNode {
  readonly type: 'table'
  readonly id?: string
  readonly columns: readonly { readonly key: string; readonly title: string; readonly width?: number }[]
  readonly rows: readonly Readonly<Record<string, DeclarativeScalar>>[]
}

export interface DeclarativeFormNode {
  readonly type: 'form'
  readonly id?: string
  readonly action: string
  readonly submitLabel?: string
  readonly fields: readonly {
    readonly name: string
    readonly label: string
    readonly kind: 'text' | 'number' | 'select' | 'switch'
    readonly required?: boolean
    readonly placeholder?: string
    readonly min?: number
    readonly max?: number
    readonly defaultValue?: string | number | boolean
    readonly options?: readonly { readonly label: string; readonly value: string | number }[]
  }[]
}

export interface DeclarativeButtonNode {
  readonly type: 'button'
  readonly id?: string
  readonly label: string
  readonly action: string
  readonly variant?: 'primary' | 'default' | 'warning' | 'danger'
  readonly disabled?: boolean
  readonly payload?: Readonly<Record<string, DeclarativeScalar>>
}

export interface DeclarativeLogTailNode {
  readonly type: 'logTail'
  readonly id?: string
  readonly title?: string
  readonly lines: readonly string[]
  readonly maxLines?: number
}

export interface DeclarativeMediaPreviewNode {
  readonly type: 'mediaPreview'
  readonly id?: string
  readonly title?: string
  readonly mediaType: 'video' | 'image'
  readonly artifactUrl: string
  readonly aspectRatio?: string
}

export interface DeclarativeTabsNode {
  readonly type: 'tabs'
  readonly id?: string
  readonly defaultTab?: string
  readonly items: readonly {
    readonly key: string
    readonly label: string
    readonly children: readonly DeclarativeNode[]
  }[]
}

export interface DeclarativeDividerNode {
  readonly type: 'divider'
  readonly id?: string
  readonly label?: string
}

export interface DeclarativeBadgeNode {
  readonly type: 'badge'
  readonly id?: string
  readonly label: string
  readonly tone?: DeclarativeTone
}

export interface DeclarativeEmptyNode {
  readonly type: 'empty'
  readonly id?: string
  readonly title: string
  readonly description?: string
}

export interface DeclarativeProjectPickerNode {
  readonly type: 'projectPicker'
  readonly id?: string
  readonly label?: string
  readonly action: string
  readonly selectedProjectId?: string | null
  readonly placeholder?: string
  readonly filterKinds?: readonly string[]
  readonly allowClear?: boolean
}

export interface DeclarativeProjectCardNode {
  readonly type: 'projectCard'
  readonly id?: string
  readonly projectId: string
  readonly title?: string
  readonly subtitle?: string
  readonly showPacks?: boolean
  readonly showPath?: boolean
  readonly action?: string
  readonly actionLabel?: string
}

export interface DeclarativeAssetGridNode {
  readonly type: 'assetGrid'
  readonly id?: string
  readonly projectId: string
  readonly categories?: readonly PluginProjectAssetCategory[]
  readonly selectedPath?: string | null
  readonly action?: string
  readonly columns?: number
  readonly showFilter?: boolean
  readonly showPreview?: boolean
  readonly maxItems?: number
}

export type DeclarativeNode =
  | DeclarativeColumnNode
  | DeclarativeRowNode
  | DeclarativeCardNode
  | DeclarativeAlertNode
  | DeclarativeStatNode
  | DeclarativeInfoRowsNode
  | DeclarativeProgressNode
  | DeclarativeTableNode
  | DeclarativeFormNode
  | DeclarativeButtonNode
  | DeclarativeLogTailNode
  | DeclarativeMediaPreviewNode
  | DeclarativeTabsNode
  | DeclarativeDividerNode
  | DeclarativeBadgeNode
  | DeclarativeEmptyNode
  | DeclarativeProjectPickerNode
  | DeclarativeProjectCardNode
  | DeclarativeAssetGridNode

export interface PluginHostApi {
  readonly context: {
    readonly pluginId: string
    readonly version: string
    readonly dataDir: string
    sharedDir(toolId: string, version: string): Promise<string | null>
    readonly capabilities: {
      has(cap: PluginPermission): boolean
      list(): readonly PluginPermission[]
    }
  }
  readonly projects: PluginProjectsApi
  readonly tasks: {
    start(spec: { readonly title: string; readonly detail?: string; readonly viewId?: string }): Promise<string>
    progress(
      taskId: string,
      patch: { readonly progress?: number | null; readonly detail?: string; readonly rateText?: string; readonly title?: string }
    ): Promise<void>
    log(taskId: string, line: string): Promise<void>
    finish(
      taskId: string,
      outcome: { readonly status: 'completed' | 'failed' | 'cancelled'; readonly detail?: string }
    ): Promise<void>
    onCancel(taskId: string, cb: () => void | Promise<void>): () => void
  }
  readonly ui: {
    setViewSchema(viewId: string, schema: DeclarativeNode): Promise<void>
    postIframeMessage(viewId: string, msg: unknown): Promise<void>
    registerMediaArtifact(filePath: string, mimeType: string, viewId?: string): Promise<string>
  }
  readonly storage: {
    getState<T = unknown>(key: string): Promise<T | undefined>
    setState(key: string, val: unknown): Promise<void>
  }
}
