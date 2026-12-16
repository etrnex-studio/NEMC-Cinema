# NEMC Cinema

面向 **NEMC Dev Workbench** 与网易《我的世界》基岩版（ModSDK）开发者的电影级运镜导演与原生 GPU 无黄框录制插件。

## 核心能力

- **可视化运镜与关键帧导演（ModSDK + Studio UI）**
  - 侧边栏主工作台（`cinema-studio`）与插件设置控制台（`cinema-hub`），100% 离线运行于 `nw-plugin://` 沙箱，自动同步工作台 `--nw-*` 深浅主题变量。
  - 交互式 2D 顶视样条轨迹视口（拖拽关键帧 X/Z、实时视锥体与 Look-At 瞄准线）+ 多轨时间轴（关键帧与 Dwell 停留段、FOV/Roll 曲线、Cue 事件轨、可拖拽播放头）。
  - 离心 Catmull-Rom（$\alpha = 0.5$）、Cubic Hermite 与线性插值，支持最短弧 Yaw 跨越 $\pm 180^\circ$、Look-At 自动解算、实时 FOV / 伪正交等轴测视图、希区柯克滑动变焦（Dolly Zoom）与 6 种缓动曲线（含 `cubicBezier`）。
  - 临时挂载（`ephemeral`）导演行为包 `cinema_director_bp` 与资源包 `cinema_director_rp`，基于 `GameRenderTickEvent` + `ScreenNode.Update()` 高帧率驱动机位、沿途区块与视锥预热、以及 `HideHudGUI` + 空屏 `PushScreen` 彻底隐藏 HUD。

- **原生 GPU 无黄框录制与即录即播（DX12 / DX11 / OpenGL + FFmpeg / NVENC 零拷贝）**
  - 通过 `contributes.mcdk`（`id: "etrnex.nemc-cinema"`, `injectionMode: "config"`）自动挂载 `native/win-x64/nemc_cinema_mcdk.dll` 并向游戏进程注入 `nemc_cinema_hook.dll`（零静态 GPU DLL 导入，支持 RenderDragon Windows DX12 / DX11 及网易旧版 OpenGL）。
  - 双编码管线可选：默认**标准管道（全显卡兼容）**（3 槽异步 GPU 回读环 + 独立 D3D12 回读线程 + 32 MB 管道直连 FFmpeg），以及可选**显存零拷贝直编（`nvenc_zerocopy`）**（GPU 显存内 `ID3D11VideoProcessor` BT.709 NV12 转换/缩放/遮幅 + 进程内 NVENC 直编 + FFmpeg 无损直封，不支持时自动无缝回退标准管道），配合**极速停录（分片 MP4）**与逐帧毫秒耗时遥测。
  - 录制进度实时接入工作台任务中心，成片自动注册 `nw-media://` 并在导演室与控制台内嵌播放。

- **Win32 虚拟时钟慢动作、逐帧锁步离线渲染与 MCP 实时同步**
  - 支持 `realtime`（实时）、`slowmo`（`0.1x–1.0x` 无锁 SeqLock 单调虚拟时钟慢放）与 `framestep`（1:1 `Present` 锁步逐帧离线渲染 + 零中断 Named Pipe 轮询 + 精确 `maxFrames` 自动停录 + 低帧率看门狗保护 + 锁步期 VSync/Tearing 解除）。
  - 支持多镜头勾选顺序批量渲染，并在 Take 之间自动执行场景快照与恢复（`snapshot_scene` / `restore_scene`）。
  - 内置 12 个全中文化 MCP 工具（含 `save_shot` / `delete_shot` 实时推送界面与 `shots.json` 磁盘热重载），AI 编排运镜无需重载插件即可实时同步至导演室。

## 目录结构

- `plugin.json`：Workbench 插件清单（权限、视图、临时包、MCDK 注入、MCP 工具）
- `src/`：Worker 控制面（`index.mjs`、`store.mjs`、`spline.mjs`、`bridge.mjs`、`orchestrator.mjs`）
- `ui/`：零外链离线 Visual Cinema Studio（`index.html`、`styles.css`、`app.js`）
- `packs/`：ModSDK 导演临时行为包与资源包（`cinema_director_bp`、`cinema_director_rp`）
- `native/`：C++ MCDK 宿主插件与原生 GPU 捕获/虚拟时钟 Hook（构建产物位于 `native/win-x64/*.dll`）
- `scripts/`：打包校验（`pack.mjs`）、图标生成（`generate-icon.mjs`）与 Worker 单元测试（`test-worker.mjs`）

## 本地校验、测试与打包

```powershell
node scripts/pack.mjs --check-only
python -B packs/tests/test_cinema_director.py
node --test scripts/test-worker.mjs
node scripts/pack.mjs
```

打包产物位于 `dist/nemc-cinema-0.2.0.nwplugin` 与对应的 `.sha256` 校验文件；当 `native/win-x64/nemc_cinema_mcdk.dll` 存在时，`scripts/pack.mjs` 会自动计算并同步 64 位小写 SHA256 到 `plugin.json`。
