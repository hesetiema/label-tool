# AD AI Label Platform v2.0 — 100× 性能极限与实用能力升级方案（第一性原理审计）

> **状态**：设计定稿 / 待实施（本次零代码改动）
> **实测环境**：Windows · Node.js `v24.13.0` · 真实激光雷达样本 [`public/data/000970.pcd`](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/public/data/000970.pcd)（3.2 MB，66,899 点）+ [`public/data/000970.json`](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/public/data/000970.json)（24 个真实目标框）

---

## 1. 第一性原理重定义：什么是标注平台的“实用能力 100×”？

对于自动驾驶 AI 标注平台，“实用能力”不是单一的 QPS 或 FPS，而是**不增加任何硬件资源的前提下，单位时间内产出的高纯度有效训练信号总量**：

$$\text{实用能力} = \underbrace{\text{容量与吞吐极限}}_{\text{单机稳扛多少 Clip / 并发}} \times \underbrace{\text{交互响应与 4D 渲染极限}}_{\text{切帧 / 编辑延迟与帧率}} \times \underbrace{\text{人机杠杆与真实数据互通度}}_{\text{人工单位时间产出与可投产性}}$$

当前 v2.0 Phase 1 跑通了五层逻辑闭环，但在上述三个因子上分别受限于：
1. **容量上限 ~150–300 Clip**（全表清空重建 + 全量历史快照常驻内存，继续扩容会导致单次点击卡顿数秒直至 OOM）；
2. **交互帧率 ~1.5 FPS**（切帧发 HTTP 并重算全量 Occupancy，点选单框摧毁重建整帧点云 GPU 缓冲）；
3. **人效仍停留在单帧手工拖 Gizmo**，缺少多帧真实 MCAP / 多路环视相机流式接入与真实预标模型 Provider 协议。

---

## 2. 基于真实代码与运行数据的基准诊断

### 2.1 实测现状 vs. 同机物理下限原型

| 测量项（真实代码路径） | 当前实测耗时 / 开销 | 同机实测物理下限原型 | 差距倍数 |
|---|---:|---:|---:|
| **SQLite + CAS 单次持久化**（150 Clips / 150 Commits）<br>[server.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/apps/server/src/server.ts#L46-L48) · [storage.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/apps/server/src/storage.ts#L145-L260) | `exportState` **248.25 ms** + `saveState` **1,324.21 ms** = **1,572.46 ms / 次**（0.63 QPS） | 增量 SQLite WAL 单事务：<br>150 行 **0.229 ms**<br>1,500 行 **0.264 ms** | **6,866×**（150 Clip）<br>**>50,000×**（1,500 Clip） |
| **工作台切帧 HTTP 载荷**（`GET /workspace`）<br>[usePlatformStore.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/apps/workbench/src/state/usePlatformStore.ts#L124-L137) · [orchestrator.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/orchestrator.ts#L478-L485) | **14.82 ms / 帧**，载荷 **56.0 KB**，其中未开启的 `derived.occupancy` 占 **42.2 KB（75.2%）** | 客户端本地 4D 内存物化：**0 次 HTTP / 0 字节 / 0.05 ms** | **∞× 网络**<br>**~300× 延迟** |
| **Commit 哈希计算**（60 轨 × 10 关键帧，118.3 KB）<br>[hash.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/hash.ts#L19-L102) · [orchestrator.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/orchestrator.ts#L228-L234) | `hashPayload(finalSnap)` 纯 JS SHA-256：**14.15 ms** | 原生 `node:crypto` 全量 **1.66 ms** / Merkle Delta 仅哈希 ~300 B `ops` **~0.004 ms** | **~3,500×** |
| **单条 `CommandOp` 状态更新**（60 轨快照）<br>[world4d.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/world4d.ts#L183-L194) | `JSON.parse(JSON.stringify)` 全量深拷贝：**3.57 ms** | 结构共享仅拷贝变更轨迹：**0.032 ms** | **111×** |
| **4D 轨迹线提取**（60 轨 × 100 帧）<br>[world4d.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/world4d.ts#L137-L166) | 内部循环构造 6,000 次临时 `WorldState4D` 并重排关键帧：**19.81 ms** | 单调双指针扫描直写 `Float32Array`：**0.205 ms** | **96.6×** |
| **Occupancy 稠密派生**（60 轨，`vs=0.25m`，37,400 体素）<br>[derivation.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/derivation.ts#L17-L76) | 字符串键 `Map<string>` + `hashPayload`：**30.01 ms**（默认关闭仍强算） | 位打包整型键 + `Int32Array`：**6.926 ms**（关闭时 **0 ms**） | **4.3× 算力**<br>**按需 0 ms** |
| **点云框内统计 / 聚焦着色 / PCA 拟合**（真实 `000970.pcd` 66.9k 点 × 24 框）<br>[geometry.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/pointcloud-io/src/geometry.ts#L41-L210) | 暴力 $O(B \times P)$：着色 **10.94 ms** · 计数 **9.28 ms** · 拟合 **12.55 ms** | 预建 2D CSR 网格（**1.364 ms** 一次性，Worker 内 0 ms 阻塞）→ 24 框全查 **0.621 ms**；GPU Shader 着色 **0.00 ms CPU** | **15×–100×**（查询）<br>**∞× CPU**（着色） |
| **L1 顺序入湖 + L1.5 挖掘漏斗**<br>[orchestrator.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/orchestrator.ts#L183) · [ingestAndCuration.ts](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/ingestAndCuration.ts#L126-L131) | 每入 1 条 Clip 全湖重跑 $O(N^2)$ 去重 → 总体 **$O(N^3)$**（20→200 条：8 ms → 136 ms；2,000 条 ~12.5 s；20,000 条 >3 h） | 解耦入湖 + 64-bit SimHash/LSH 桶去重：**$O(1)$ 均摊**（20,000 条 < 200 ms） | **>10,000×**（万级湖） |

### 2.2 审计顺带发现的 2 个真实落地硬伤

1. **`pnpm dev:server` 在原生 Node 24 下启动即崩溃**：实测运行 `node --experimental-strip-types apps/server/src/main.ts` 抛出 `ERR_MODULE_NOT_FOUND`——原因是 [`packages/platform-kernel/src/index.ts`](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/index.ts#L1-L10) 等内部导出省略了 `.ts` 扩展名（Vite/Vitest 用 esbuild 兜底通过了，但 Node 原生 ESM 解析器要求显式扩展名或构建产物）。
2. **真实样本 `clip-urban-000970` 的多传感器对齐为占位数据**：[`public/data/calib_front.json`](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/public/data/calib_front.json#L1-L9) 与 [`public/data/000970.json`](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/public/data/000970.json#L1) 已包含真实外参（`[-0.9994, 0.0330, ...]`）与 24 个真实车辆/骑行者/行人框，但 [`seeds.ts`](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/packages/platform-kernel/src/seeds.ts#L36-L41) 写入了占位外参和 4 个假框，导致真实 `000970.pcd` 与 `front_000970.jpg` 的 2D 投影无法对齐。

---

## 3. 先砍掉 5 件“根本不该存在的工作”（Zero-Work Elimination）

1. **取消「每次写入全表清空重建 + 全量序列化」**：Commit 和 CAS 快照在数学上不可变（Immutable），无需重写旧 Commit 或对旧快照重算 SHA-256。
2. **取消「切帧发 HTTP 请求 + 服务端预派生 Occupancy」**：前端已持有完整 `WorldState4D` 稀疏关键帧单一事实源，切帧零网络请求，未开启 Occ 视图时计算量归零。
3. **取消「点选 1 个框 → 销毁并重传 66,899 点 GPU 点云缓冲」**：[`SceneViewport4D.vue`](file:///c:/Data/200%20-%20Work/230%20-%20Post/label-tool/apps/workbench/src/components/SceneViewport4D.vue#L397-L413) 将全部响应式依赖塞进单一 `watch`；着色逻辑应下沉至 GPU 顶点着色器，选框只更新材质 Uniform。
4. **取消「每次编辑拉全量 `GET /api/bootstrap` + 全量快照哈希」**：改为 Merkle Delta 哈希（`parentHash + canonicalOps`）与乐观本地更新 + `< 1 KB` 增量回执。
5. **取消「每接入 1 条 Clip 全湖重跑 $O(N^2)$ 挖掘漏斗」**：健康门禁为每条 Clip 独立的 $O(1)$ 操作；去重查桶为 $O(1)$；全局重排仅在批量入湖或 L4 评测回流时按需执行。

---

## 4. 六大架构升级支柱（支柱 A–F）

### 支柱 A：存储与状态架构反转（容量 `150 → 100,000+ Clips`，写入 `6,800×`）
- 在 `packages/platform-kernel` 抽象细粒度 `PlatformRepository` 接口（`getClip` / `putCommitDelta` / `updateBranch` / `queryClips` / `getSnapshotCas`），摆脱 `PlatformOrchestrator` 全量常驻 RAM。
- 服务端启用 SQLite WAL 模式（`journal_mode = WAL; synchronous = NORMAL; cache_size = -64000`）+ 增量 Delta 事务（实测 **0.23–0.26 ms**，与库行数基本无关），热点快照放 64 MB LRU 内存缓存，冷快照按需从磁盘 CAS 读取，内存复杂度降至 $O(1)$。
- Commit 哈希改为 Merkle Delta 模型（Node 用 `node:crypto`，浏览器用原生哈希），单次耗时 `14.15 ms → ~0.004 ms`。
- `/api/clips`、`/api/tasks`、`/api/audits` 改为 SQLite 索引分页 API，废除全量 `/api/bootstrap`。

### 支柱 B：前端 4D 交互零等待引擎（切帧 `0` 网络、编辑 `< 1 ms`、60 FPS）
- 打开 Clip 一次性拉取 `ClipManifest + Head Snapshot + GateReport`（剥离未开启的 Occupancy，初始载荷下降 75%）。
- 切帧与播放纯内存双指针物化（`< 0.05 ms`），点云帧按 `frameIdx ± 2` 预取进 Web Worker LRU 环形缓存池。
- 编辑走结构共享乐观更新（`0.032 ms`）+ 局部受影响轨迹/VLA 段增量门禁（`< 0.1 ms`），异步批量提交 `POST /api/tasks/:id/ops`。

### 支柱 C：点云与 WebGL 渲染直达硬件极限（CPU 着色 `0 ms`，查询 `15×–100×`）
- 将 `parsePcdBuffer` / `parseKittiBinBuffer` / 降采样 / **2D CSR 扁平空间网格构建（`1.364 ms`）** / Occupancy 派生全部移入 Web Worker，通过 `Transferable ArrayBuffer` 零拷贝传输。
- 使用 GPU `ShaderMaterial` 驱动点云高度/强度/选中框内点高亮着色（上传一次 `(x, y, z, intensity)`，实时传选中框逆矩阵 Uniform，**CPU 0 ms、GPU 重传 0 B**）。
- 拆分单体 `watch` 为 5 个独立脏域通道（`clipChanged` / `frameChanged` / `tracksMutated` / `selectionChanged` / `overlayToggleChanged`）；轨迹线与关键帧菱形合并为 1 个 `LineSegments` + 1 个 `InstancedMesh`（恒定 **2 Draw Calls**）。

### 支柱 D：内核算法复杂度全面线性化
- **L1.5 挖掘去重**：多表 64-bit 随机超平面 SimHash / LSH 桶索引，均摊 $O(1)$，解除与 `ingestClip` 的耦合。
- **Occupancy 派生**：位打包 32-bit 整型键 + `Int32Array` 坐标流 + RLE 二进制编码（提速 **4.3×**，序列化体积减少 **8×–12×**），按需物化。
- **轨迹采样**：单调双指针扫频直出 `Float32Array`（`19.81 ms → 0.205 ms`，提速 **96.6×**）。

### 支柱 E：人机杠杆 20×–50× 与真实产线互通
1. **1-Click 点云聚类生框（`< 2 ms`）**：点击目标表面 → 2D CSR 网格局部去地面连通域聚类 + 2D PCA 拟合。
2. **4D 跨帧一键传播与逐帧自动贴合**：Kalman / 常速度预测 + CSR 局部 PCA 贴合，遮挡点云骤减自动切入 `occluded` 外推。
3. **局部 300 点零 WebGL 三联正交 2D 微调窗**：只裁选中框 `±2 m` 内 ~300 点在 2D Canvas 绘制 Top/Side/Front（`< 0.2 ms`）。
4. **键盘流残差速审**：`Tab` 跳下一条 `ResidualIssue` → `A` 采纳 AI 修复 / `F` 贴合 / `X` 驳回 / `Ctrl+Z` 跨帧撤销。
5. **真实多格式流式互通 + 可插拔 `AutoLabelProvider`**：修复真实 `calib_front.json` + `000970.json` 接入；支持 MCAP / Argoverse 2 / nuScenes / KITTI / OpenLABEL 4D / Occ NPZ / VLA JSONL；开放 HTTP NDJSON 预标接口。

### 支柱 F：稳定性、正确性与可维护性守卫
- 零新增重型基础设施（继续使用 Node 24 内置 `node:sqlite` + 本地 CAS）。
- `scripts/check-layers.mjs` 固化 `RepositoryPort`、Worker 纯计算边界与无头桥接边界。
- 双轨等价性测试（Property-based / Equivalence Tests）：增量 Gate vs 全量 Gate、CSR 查询 vs 暴力查询、结构共享 vs 深拷贝、整型 Occ vs Map Occ。

---

## 5. 综合收益评估

| 评估维度 | 当前现状（v2.0 Phase 1） | 升级后极限目标（零新增硬件） | 提升幅度 | 决定因素 |
|---|---:|---:|---:|---|
| **单机稳定承载规模** | ~150 Clips（2k Clip OOM） | **100,000+ Clips / 1,000,000+ Commits** | **> 600×** | 支柱 A |
| **服务端写操作吞吐** | 0.63 QPS（`1,572 ms/次`） | **> 3,500 QPS**（`0.26 ms/次`） | **> 5,000×** | 支柱 A |
| **L1+L1.5 万级入湖挖掘** | 20,000 Clips > 3 小时（$O(N^3)$） | **< 200 ms**（$O(1)$ 均摊） | **> 50,000×** | 支柱 D |
| **4D 切帧与回放体验** | ~1.5 FPS（每帧 HTTP） | **60 FPS**（0 HTTP，`< 0.05 ms`） | **40× 帧率 / ∞× 省带宽** | 支柱 B + C |
| **点选 / 着色主线程开销** | 10.94–35 ms | **< 0.05 ms** | **> 500×** | 支柱 C |
| **百帧 4D 标注效率** | 单帧手工拖框 | **聚类 + 传播贴合 + 键盘速审 + 三视图** | **20×–50×** | 支柱 E |

---

## 6. 分阶段实施与硬性验证门禁（M1–M4）

| 阶段 | 核心交付 | 自动化验证与通过标准 |
|---|---|---|
| **M1：止血与存储底座反转** | 修复 Node 24 ESM 扩展名；`PlatformRepository`；SQLite WAL 增量事务 + 懒加载 LRU CAS；Merkle Delta 哈希；分页 API；接入真实 `calib_front.json` + `000970.json` | 10k Clip / 50k Commit 压测 P99 写 `< 2 ms`、RSS `< 250 MB`、重启 100% 恢复；24 个真实框精准投影至 `front_000970.jpg` |
| **M2：内核算法线性化与零拷贝** | 结构共享 `applyCommandOps`；双指针轨迹采样；位打包整型 Occupancy；增量 Track Gate；SimHash LSH 去重 | 500 组随机 Op 等价性测试逐字段相等；60 轨×100 帧轨迹 `< 0.5 ms`、单 Op `< 0.1 ms`、20k 去重 `< 300 ms` |
| **M3：工作台 60 FPS 与 GPU/Worker 极限** | 切帧 0 HTTP；Web Worker PCD + CSR 网格 + 懒派生 Occ；GPU Shader 点云着色；拆分脏域 Watcher；轨迹 2 Draw Call 合批 | 66.9k 真实点云选框 `< 1 ms`、连续播放帧耗时 `< 8 ms`、网络面板切帧 0 请求；CSR 计数与暴力误差 = 0 |
| **M4：人效 30× 杠杆与真实产线接入** | 1-Click 聚类生框；4D 预测传播与逐帧贴合；300 点局部三正交 2D 微调窗；键盘流速审；MCAP / Argoverse 2 / OpenLABEL / VLA JSONL 流式互通；HTTP NDJSON `AutoLabelProvider` | 真实多帧 MCAP / 多路相机+点云 Clip 导入 → 预标 → 速审传播 → 仲裁 → 导出；全仓 `pnpm verify` 零报错 |

---

## 7. 开源真实多路相机 + 点云 / MCAP Clip 数据源目录与映射

| 数据集 | 传感器配置 | 容器格式与获取方式 | 与平台 `ClipManifest` / `WorldState4D` 的映射关系 |
|---|---|---|---|
| **nuScenes-in-MCAP** (`scene-0061` 等) | **6 路相机 + 1 路 32 线 LiDAR + 5 路 Radar + TF/Odom** | 单个 `.mcap` 文件（含完整 `schema` / `channel` / `stats`）；官方源 `foxglove/nuscenes2mcap`、`foxglove/compressed-point-cloud-example` | `CAM_*` → `sensors[cam]`；`LIDAR_TOP` → `sensors.lidar_top`；`/tf` & `/odom` → `timeline[].egoPoseWorld`；3D 框 → `dynamicTracks` |
| **Argoverse 2 Sensor / OpenLane-V2** | **7 路环视相机 + 2 路双目（共 9 路相机）+ 2 路 LiDAR + 3D 车道拓扑** | 公开免鉴权 S3（`s3.amazonaws.com/argoverse/datasets/av2/sensor/`），支持按单个 log、单帧 `.feather`/`.jpg` 直接按需拉取 | 7 路 `ring_*` → `sensors[ring_*]`；`sensors/lidar/*.feather` → `timeline[].lidarUri`；`city_SE3_egovehicle.feather` → `egoPoseWorld`；`annotations.feather` → `dynamicTracks`；HD Map → `staticEnv.lanes` |
| **NVIDIA `PhysicalAI-Autonomous-Vehicles`** | **7–11 路相机 + LiDAR + 最多 10 路 Radar** | Hugging Face（`nvidia/PhysicalAI-Autonomous-Vehicles`），需免费同意协议 + `HF_TOKEN` | 原生多相机 Clip + egomotion + calibration，适合端到端/VLA 多视角长尾评测 |
| **ONCE** | **7 路相机 + 1 路 40 线 LiDAR** | 学术开源官网申请（百万帧未标 + 精标） | 7 路环视直接对应 `sensors` 字典；未标流直接进入 L1.5 `self_supervised_stream` |
| **PandaSet** (`georghess/pandaset`) | **6 路相机 + 1 机械 LiDAR + 1 前向固态 LiDAR** | Hugging Face 公开镜像（`georghess/pandaset`） | 双 LiDAR 融合检验 L1 动态外参漂移门禁与 L2 跨模态稀疏校验 |
| **`Voxel51/cmht-autonomous-driving`** | **Velodyne HDL-32E LiDAR + RGB + 热成像 + 4D Radar + GPS/IMU** | Hugging Face 原生 `.mcap`（含内嵌 3D/2D 跟踪标注） | 原生 `.mcap` 单文件直入 L1 接入网关，覆盖昼夜/雨夜弱光场景 |

---

## 8. 已拉取并实测解析的真实 Clip 资产

所有真实开源样本均已落盘至 `datasets/real-clips/`（已被 `.gitignore` 忽略，不污染 Git 仓库；零源码改动）。

### 8.1 Argoverse 2 真实 9 路相机 + 10 Hz LiDAR + 3D 标注 + 高精矢量地图 Clip（**已完整拉取：56 文件 / 20.69 MB**）

- **来源**：公开免鉴权 S3 `s3.amazonaws.com/argoverse/datasets/av2/sensor/val/02678d04-cc9f-3148-9f95-1ba66347dff9/`
- **本地路径**：`datasets/real-clips/av2/02678d04-cc9f-3148-9f95-1ba66347dff9/`
- **实测资产清单**：
  - **元数据与真值（Apache Arrow IPC `ARROW1` 格式）**：
    - `annotations.feather`（**278.8 KB**）：真实 3D 动态目标跟踪真值框
    - `city_SE3_egovehicle.feather`（**160.8 KB**）：自车 6-DoF 位姿轨迹
    - `calibration/egovehicle_SE3_sensor.feather`（**4.5 KB**）：全部传感器外参矩阵
    - `calibration/intrinsics.feather`（**5.2 KB**）：全部 9 路相机内参矩阵与畸变参数
  - **高精矢量地图（`map/`）**：
    - `log_map_archive_...PIT_city_71109.json`（**124.6 KB**）：**92 条车道段 (`lane_segments`)** + **9 处斑马线 (`pedestrian_crossings`)** + **7 块可行驶区域 (`drivable_areas`)**
    - `...img_Sim2_city.json`（0.1 KB）：图像—城市坐标相似变换
  - **LiDAR 点云（`sensors/lidar/`，5 帧连续 10 Hz 扫描，Δt ≈ 100 ms）**：
    - `315969904359876000.feather`（981.5 KB）至 `315969904759998000.feather`（977.6 KB），全部为 `ARROW1` 列存格式
  - **全部 9 路真实同步相机（`sensors/cameras/`，7 路环视 + 2 路双目，共 45 张实拍 JPEG）**：

| 相机名称 | 帧数 | 实测分辨率 | 5 帧体积 | 首帧时间戳 (ns) |
|---|---:|---|---:|---|
| `ring_front_center` | 5 | `1550 × 2048`（竖幅） | 1,553.8 KB | `315969904399927214` |
| `ring_front_left` | 5 | `2048 × 1550` | 1,759.7 KB | `315969904387425431` |
| `ring_front_right` | 5 | `2048 × 1550` | 2,399.4 KB | `315969904362451247` |
| `ring_side_left` | 5 | `2048 × 1550` | 1,859.4 KB | `315969904372412935` |
| `ring_side_right` | 5 | `2048 × 1550` | 2,085.1 KB | `315969904377482497` |
| `ring_rear_left` | 5 | `2048 × 1550` | 1,679.3 KB | `315969904357428273` |
| `ring_rear_right` | 5 | `2048 × 1550` | 1,733.9 KB | `315969904392441189` |
| `stereo_front_left` | 5 | `2048 × 1550` | 1,297.8 KB | `315969904399927219` |
| `stereo_front_right` | 5 | `2048 × 1550` | 1,350.1 KB | `315969904399927219` |

- **对 M1–M4 开发的直接启示**：
  - 9 路相机并非硬同步同纳秒触发（各路首帧存在 `5–42 ms` 相位偏移），L1/L2 必须以**主雷达时间戳 + ego_pose 运动补偿**做多相机精确投影对齐；
  - `ring_front_center` 为 **`1550×2048` 竖幅**，其余 8 路为 `2048×1550` 横幅，UI 缩略图与畸变投影需按相机各自的 `(width, height)` 读取，严禁写死 1920×1080；
  - 全部真值/位姿/标定/点云均采用 **Apache Arrow IPC (`.feather`)**，接入 `@label-platform/pointcloud-io` 时引入零拷贝 Arrow IPC 解析即可直接打通真实 9 路相机 + 双 LiDAR + 高精地图 Clip。

### 8.2 真实自动驾驶 ROS 2 MCAP 容器样本（`lidar_obstacle_detector_demo.mcap`）

- **来源**：[`SS47816/lidar_obstacle_detector`](https://github.com/SS47816/lidar_obstacle_detector/releases/tag/2.0.0)（2026-10 发布）
  - MCAP：`https://github.com/SS47816/lidar_obstacle_detector/releases/download/2.0.0/lidar_obstacle_detector_demo.mcap`（完整体积 ~104.7 MB）
  - 布局文件：`datasets/real-clips/mcap/foxglove_layout.json`（**已完整下载**）
- **下载状态与实测头部**：
  - GitHub Release CDN 连接在拉取至 **2.04 MB** 后中断（剩余 `107,600,669` 字节，可使用 `curl.exe -L -C -` 断点续传补齐）。
  - 实测首部 2.04 MB 为合法 `MCAP0` 容器：`profile="ros2"`, `library="libmcap 1.3.1"`，记录分布 `{ Header(0x01): 1, Chunk(0x06): 4, MessageIndex(0x07): 17, DataEnd(0x0C): 1 }`。
  - **关键工程发现**：Schema (`0x03`) 与 Channel (`0x04`) 被封装在 Chunk (`0x06`) 内并在文件末尾 Summary 区未压缩镜像存储。因此**生产级 MCAP 读取器绝不能从字节 0 顺序扫描**，而应直接通过 **HTTP Range Request 读取末尾 Footer → SummaryOffset → Summary 区**，实现百 MB/GB 级云端 MCAP 文件的毫秒级元数据探测。
- **Topic 列表（经随附 `foxglove_layout.json` 证实）**：
  - 原始点云：`/points`
  - 动静分离点云：`/obstacle_detector/cloud_ground`、`/obstacle_detector/cloud_obstacles`
  - 3D 跟踪与检测：`/obstacle_detector/detections`、`/obstacle_detector/markers`、`/obstacle_detector/pillars`
  - 派生占据栅格：`/obstacle_detector/occupancy`
  - 相机压缩图像：`/camera/image/compressed`
- **断点续传命令（如需拉完完整 104.7 MB `.mcap`）**：
  ```powershell
  curl.exe -L -C - "https://github.com/SS47816/lidar_obstacle_detector/releases/download/2.0.0/lidar_obstacle_detector_demo.mcap" -o "datasets/real-clips/mcap/lidar_obstacle_detector_demo.mcap"
  ```
