# 自动驾驶 AI 标注平台 v2.0 — 系统分层架构与数据契约设计书

> **设计基线**：基于第一性原理闭环的五层架构（L1–L5）、双通道/双速闭环 9 步数据链路，以及 `@scenio/scene-editor@0.9.0` 3D 场景编辑内核构建的 TypeScript 全栈同构自动驾驶数据生产平台。

---

## 1. 设计目标与四大架构不变量

传统标注平台将“单帧画框工具”与“人工派单流水线”简单拼接，在面对 **4D 时空感知、3D Occupancy、端到端规划与 VLA（Vision-Language-Action）** 时会出现多任务真值漂移、GPU 重建成本失控与长尾迭代缓慢三大瓶颈。

本平台从零构建，严格遵守以下**四大架构不变量**：

1. **原子单位是 4D Clip，而非离散单帧**
   所有动态轨迹、静态车道拓扑与交通信号均定义在 Clip 级统一世界坐标系（`LOCAL_ENU_Z_UP`）中；传感器单帧仅是该 4D 世界在特定纳秒时间戳下的观测切片。
2. **单一事实源（SSOT）+ 确定性派生**
   离线教师模型与人工审核员仅修改核心 `WorldState4D` 与 `E2EAndVLAAnnotation`。稠密真值（3D Occupancy、Scene Flow、2D 投影框）全部由确定性派生引擎按 `commit_hash` 自动生成；人工对稠密层的局部修正仅保存稀疏差量补丁（`OverridePatch`）。
3. **漏斗前置与置信度路由（AI 主产，人类只处理残差）**
   100% 回传流先经轻量健康门禁与挖掘漏斗，筛出 1%~5% 高价值池才启动按需 4D 重建与教师模型预标；再由“规范即代码”门禁引擎分流——**高置信零冲突样本直接短路入库**，仅将冲突项与低置信度残差路由至 HITL 工作台，且**人工修改后必须二次过门禁**。
4. **不可变事件溯源（Git for Data）**
   原始传感器数据零拷贝只读；每一次 AI 预标、人工增量编辑（`CommandOp[]`）与仲裁裁决均生成内容寻址的 `AnnotationCommit`，绑定四元组（`clip_id`、`commit_hash`、`ontology_version`、`calib_id`），彻底杜绝时空数据泄露并保障 100% 训练可复现。

---

## 2. 五层系统架构与双闭环拓扑（L1–L5）

```mermaid
flowchart TB
    subgraph L1["L1 接入、合规与选样底座 (Edge · Ingest · Curation)"]
        I1["回传接入\n断点续传 · 完整性校验 · 携带触发器/模型版本"]
        I2["时空对齐与传感器健康门禁\n10-30s Clip · 硬同步 · 绑定 calib_id · 动态外参漂移熔断"]
        I3["脱敏与合规隔离区\n人脸/车牌/地理围栏 · 原件隔离 · 脱敏副本入湖"]
        I4["数据湖与多模态索引\n对象存储 + CAS + 元数据 + VLM 向量索引"]
        I5{"场景挖掘与分流漏斗\n主动学习 · 语义检索 · 聚类去重 · 分布配平"}
    end

    subgraph L2["L2 4D 标注生产与质量门禁 (AI + HITL DAG)"]
        P1["按需分级 4D 重建\n点云刚体聚合 / 动静分离 / 复杂场景 3DGS"]
        P2["离线教师大模型预标\n4D 轨迹 + 静态拓扑 + Occ/Flow 派生 + VLM 指令草稿"]
        P3{"自动质检门禁\n物理 · 时序 · 跨任务一致 · VLA 符号与锚定校验"}
        P4["HITL 残差精修 (@scenio/scene-editor)\n3D 几何残差流 / 驾驶专家 VLA 与偏好对齐流"]
        P5["交叉复核与仲裁\n金标盲测注入 · 模型异常扫描 · 驳回开启新 Attempt"]
    end

    subgraph L3["L3 资产、版本与注册中心 (Assets · Registry)"]
        A1["版本化真值库 + 自监督无标池\nGit for Data · 黄金评测集 append-only 冻结"]
        A2["数据集版本与数据卡\n四元组 Pin · GeoGrid×Trip 时空防泄露 · origin 标记"]
        A3["3DGS 仿真增强与场景库\n反事实长尾合成 · 强制打 origin=synthetic"]
        A4["模型注册表\nteacher / student 版本不可变 · 绑定 prelabel_run"]
    end

    subgraph L4["L4 训练评测与双速飞轮 (Flywheel Loop)"]
        F1["模型训练\n车端端到端/VLA 模型 + 离线教师大模型"]
        F2["开闭环评测门禁\n开环切片指标 + 3DGS 闭环仿真 + 黄金集回归"]
        F3["OTA 灰度与影子模式\n车端新旧模型分歧对比"]
        F4["动态触发器回传\n云端 OTA 下发挖掘策略 · 接管/急刹/分歧打包"]
    end

    subgraph L5["L5 横切治理服务 (Cross-cutting Services)"]
        X1["本体与 Schema 注册中心\n规范即代码 · SemVer 不可变 · ROI 增量回填"]
        X2["编排与技能派单\nbatch→task · TTL 租约 · SLA · 技能路由"]
        X3["质量与 FinOps 度量\n自动放行率 · 返修率 · 算力/人力成本与切片 ROI"]
        X4["双时态血缘与审计\ntransform_run · 谁在何时基于何规范改了什么"]
        X5["权限与供应商隔离\n数据分级 · 租户隔离 · 访问审计"]
    end

    I1 --> I2 --> I3 --> I4 --> I5
    I5 -->|"80%+ 健康连续流 (零人工成本)"| A1
    I5 -->|"1%-5% 高价值待标池"| P1
    P1 --> P2 --> P3
    P1 -.->|"沉淀数字孪生场景"| A3
    P3 -->|"高置信 & 零冲突 (免标短路 + 抽样盲测)"| A1
    P3 -->|"中低置信 / 冲突残差"| P4
    P4 -->|"增量 CommandOps 二次重验"| P3
    P4 -->|"门禁全清"| P5
    P5 -->|"仲裁通过"| A1
    P5 -->|"驳回 (新 Attempt)"| P4
    A3 -->|"合成样本强制过门禁回验"| P3
    A3 -.->|"提供闭环考题"| F2
    A1 --> A2 --> F1 --> F2 --> F3 --> F4
    F2 -.->|"小时级快闭环: 失败切片直搜存量湖"| I5
    F4 -.->|"周级慢闭环: 定向采集新分布"| I1
```

---

## 3. 从传感器到可训练数据集：9 步双通道主干链路

| 阶段 | 流量比例 | 核心动作 | 关键门禁与产出 |
|---|---|---|---|
| **1. 动态定向采集回传** | 车端触发 | 按接管/AEB/影子分歧或云端 OTA 下发的轻量特征触发器打包前后 10–30s，断点续传 | 硬件 PTP 同步校验；必带 `vehicle_model_ver` 与 `trigger_rule_ver` |
| **2. 轻量接入、健康熔断与脱敏** | 100% 入站 | 解码、运动补偿、绑定静态 `calib_id` 并估计**动态外参漂移残差**；原件进合规隔离区，脱敏副本提 VLM Embedding 入湖 | 外参漂移 > 阈值或严重掉帧直接熔断进 `sensor_fault` 桶，禁入下游 |
| **3. 场景挖掘与分流漏斗** | 100% → 双流 | 规则 + 模型不确定性 + VLM 自然语言检索 + Embedding 聚类去重 + 类别配平 | **分流 A（80%+）**：自监督/世界模型预训练流；**分流 B（1%~5%）**：待精标池 |
| **4. 按需分级 4D 重建与 AI 预标** | 1%~5% + 合成 | 常规场景跑多帧点云刚体聚合+地面曲面；复杂交互跑动静分离+3DGS；Teacher 大模型产出 4D 轨迹、车道拓扑、派生 Occ/Flow 与 VLM 指令草稿 | 绑定 `ModelRegistry` 中的不可变 `prelabel_run_id` |
| **5. 自动质检门禁与置信度路由** | 100% 预标池 | 执行规范即代码（几何/动力学/跨任务一致性/VLA 动作符号与实体锚定校验） | `AUTO_APPROVE` 免标短路入库；`ROUTE_TO_HUMAN` 生成细粒度 `ResidualIssue[]` |
| **6. HITL 残差精修与专家对齐** | 仅残差项 | 基于 `@scenio/scene-editor` 交互式修 3D 框关键帧、采纳 AI 修复建议、对齐 VLA 指令区间与规划偏好；**提交强制重跑第 5 步门禁** | 计价单位从“按框计费”变为“按残差问题单校验计费” |
| **7. 交叉复核、盲测与仲裁** | 人工池 + 抽样免标池 | 混入 3%~5% 金标盲测题实时监控标注员准确率；模型异常扫描高分歧框；仲裁员裁决冲突，驳回开启新 `attempt` | 产出合入 `verified/main` 分支的合格 `AnnotationCommit` |
| **8. 时空防泄露版本化入库** | 可消费资产 | 四元组 Pin；按 **`GeoCell (含空间缓冲) × TripId`** 硬隔离划分 `train/val/golden_test`；`golden_test` 只增不改；生成数据卡 | 不可变 `DatasetRelease` 清单（支持包含或排除 `origin=synthetic`） |
| **9. 训练评测与快慢双闭环** | 飞轮反馈 | 开环评测 + 3DGS 闭环仿真暴露退化切片（Failure Slice） | **快闭环（小时级）**回第 3 步搜存量湖补标；**慢闭环（周级）**回第 1 步更新车端触发器 |

---

## 4. 核心数据 Schema 契约（六大领域 + 横切治理）

所有 Schema 均在 `packages/platform-kernel` 中提供运行时校验与 TypeScript 静态类型。

### 4.1 `ClipManifest`（L1 不可变观测、标定绑定与健康度）

- **核心约束**：不复制大体积点云/视频二进制，仅存零拷贝 `stream_uri` 与帧级 `ego_pose_in_world`；显式记录 `calib_id` 与运行时在线外参漂移检测结果 `health_gate`。
- **数据来源与合规**：`origin` 严格区分 `"road_collect" | "synthetic" | "golden_seed"`；`compliance.redacted` 为 `false` 的原件在隔离区外不可见。

### 4.2 `WorldState4D`（L2 单一事实源 SSOT）

- **`DynamicTrack4D`**：以连续轨迹为主键（而非帧内 Box 数组）。刚体目标（车辆）锁定 `canonical_size`；`keyframes` 稀疏记录世界系位姿 `SE3`、速度、转向灯/刹车灯属性、来源（`ai_auto | human_edit`）与 `confidence`；`visibility_spans` 记录 `visible | partially_occluded | fully_occluded` 区间，供插值器与时序质检器联动。
- **`StaticEnvironment4D`**：世界系 3D 车道中心线/左右边界折线、前后驱拓扑连接、交通信号灯状态时间轴及 `controlled_by_signals` 绑定关系，外加地面网格/3DGS 的 CAS 哈希引用。

### 4.3 `DerivedArtifact`（L2 确定性稠密派生与人工稀疏补丁）

- 绑定 `source_commit_hash` 与 `generator` 版本，自动从 `WorldState4D` + 点云物化出 `occupancy_3d`（稀疏体素 RLE）与 `scene_flow`（逐点/逐体素刚体+自车运动矢量）。
- 人类在工作台对局部体素的增删仅存为 `human_override_patches`，上游 3D 框微调触发重派生时自动重放补丁，兼顾跨任务一致性与人工精修保留。

### 4.4 `E2EAndVLAAnnotation`（L2 端到端动作、语言对齐与偏好）

- **`action_channels`**：对齐到帧时间轴的 `steer_rad`、`accel_mps2`、`speed_mps` 与未来自车轨迹。
- **`instruction_segments`**：分别记录 `instruction_span_ns`（语义触发区间）与 `execution_span_ns`（车辆实际执行区间），并通过 `grounding_refs` **强类型锚定到 `WorldState4D` 中的 `track_id` / `lane_id` / `signal_id`**。
- **`reasoning_chains` & `preference_comparisons`**：结构化驾驶思维链（CoT）与多候选规划轨迹的 RLHF/DPO 偏好排序及安全违规标记。

### 4.5 `GateReport` 与 `ResidualIssue`（门禁与人机交接契约）

- 门禁输出 `decision`: `"AUTO_APPROVE" | "ROUTE_TO_HUMAN" | "REJECT_TO_RECONSTRUCT"`。
- 每条 `ResidualIssue` 包含 `severity`（`blocker | warning`）、`category`（`LOW_CONFIDENCE`、`TEMPORAL_KINEMATIC`、`CROSS_TASK_CONFLICT`、`VLA_ACTION_SIGN_MISMATCH`、`GROUNDING_BROKEN`、`ONTOLOGY_SPEC`）、空间定位坐标 `world_anchor`（直接驱动 3D 视口问题图钉！）以及可选的一键修复建议 `suggested_ops: CommandOp[]`。

### 4.6 `AnnotationCommit`、`DatasetRelease` 与 L5 横切模型

- **`AnnotationCommit`**：`commit_hash = sha256(parent_hashes + ops + ontology_version)`，负载为幂等可重放的 `CommandOp[]`，支持无冲突三方合并与冲突结构化上报。
- **`OntologySpec`**：SemVer 版本不可变，定义类别几何上下限、刚体约束及 VLA `intent_tag -> 期望转向/加速度符号区间` 规则表。
- **`WorkTask`**：包含 `skill_required`（`geometry_3d | driving_expert_vla`）、乐观租约 `lease_expires_at`、`attempt` 计数、`is_golden_seed` 盲测标记及仲裁历史。
- **`DatasetRelease`**：冻结四元组清单、时空防泄露校验报告（`GeoCell × TripId` 零交叉证明）与自动生成的 `DataCard`（场景切片分布、自动化率、合成占比、血缘摘要）。

---

## 5. `@scenio/scene-editor@0.9.0` 深度融合架构

工作台不重复造 WebGL 渲染循环、射线拾取、Gizmo 控制器与场景图管理轮子，而是以 `@scenio/scene-editor` 为 3D 核心引擎，建立清晰的**职责分层**：

```mermaid
flowchart LR
    K["@label-platform/kernel\nWorldState4D + CommitOps + GateReport"] <-->|"帧物化 & Transform/Tool 映射"| B["SceneEditorBridge\n(纯函数 + 无头可测)"]
    B -->|"loadDocument / syncObjectTransform\nupdateObjectParams"| E["<scene-editor up-axis='z'\nhistory='external'>"]
    E -->|"transform-commit /\nbatch-transform-commit"| B
    K -->|"点云 / 4D轨迹 / 车道 / Occ体素"| O["ThreeRuntime.overlayRoot\nregisterOverlay + invalidateBounds"]
    K -->|"ResidualIssue world_anchor"| P["内置业务插件\nAnnotation / Clipping / Measure"]
    AI["Workbench AI Copilot"] -->|"executeTransaction(calls)"| T["createSceneToolExecutor(el)\n12项 Zod JSON-Schema 场景工具"]
    T --> E
```

1. **原生 Z-up 与受控外部历史（`up-axis="z" history="external"`）**
   - 直接启用 `@scenio/scene-editor` 0.9.0 原生的 `upAxis: "z"`（相机上方向、XY 平面网格、轨道旋转与自动取景原生适配自动驾驶右手 Z-up 坐标系）。
   - 切帧时通过 `syncObjectTransform` 与增量 `addObject/removeObject/updateObjectParams` 静默同步当前帧物化 OBB，不污染撤销栈；用户在 3D 视口拖拽 Gizmo（支持多选质心 `batch-transform-commit`）后，映射为平台的 `UPSERT_TRACK_KEYFRAME` `CommandOp`，实现跨帧 4D 撤销重做。
2. **航向角轴锁与原地视觉状态更新**
   - 切换至旋转模式（`rotate`）时自动调用 `setTransformAxes({ x: false, y: false, z: true })`，物理级阻止标注框产生非法 Roll/Pitch 倾斜；平移/缩放模式恢复 `{ x: true, y: true, z: true }`。
   - 注册 `track-obb-3d` 自定义对象工厂（返回 `CustomObjectHandle`），当对象的置信度、预标虚线态、残差告警态或类别颜色变化时，通过 `updateObjectParams(id, params)` 原地切换材质，**零几何销毁重建**。
3. **`overlayRoot` 高频只读叠加层隔离**
   - 点云（`THREE.Points`）、跨帧 4D 轨迹线、静态 3D 车道线/信号灯、3D Occupancy（`THREE.InstancedMesh`）与 Scene Flow 箭头全部通过 `runtime.registerOverlay(group)` 挂载至 `overlayRoot`，彻底隔离在 `SceneDocument`、射线拾取、Gizmo 与导出之外，并在点云切换后调用 `runtime.invalidateBounds()` 让 `autoClipPlanes` 自动适配百米级车规视距。
4. **三大内置插件与 AI Agent 工具协议直连业务**
   - **`createAnnotationPlugin`**：将 `GateReport.residual_issues` 挂载为 3D 空间问题锚点，利用 `getProjected()` 渲染零遮挡屏幕浮动问题卡，点击直接选中对应轨迹并定位关键帧。
   - **`createClippingPlugin`**：一键开启 Z 轴高度剖切（切掉车顶/树冠看内部点云贴合度）。
   - **`createMeasurePlugin`**：标注员在视口内直接进行 3D 空间测距校验目标尺寸。
   - **`createSceneToolExecutor`**：暴露 SDK 原生 12 项 Zod 校验场景工具，支持通过原子事务 `executeTransaction` 执行批量对齐/微调，失败自动回滚。

---

## 6. Monorepo 目录拓扑与分层依赖守卫

```text
label-tool/
├── packages/
│   ├── platform-kernel/      # @label-platform/kernel：零 DOM / 零 Three 同构五层内核（L1-L5 Schema、门禁、版本库、派单、派生、飞轮）
│   └── pointcloud-io/        # @label-platform/pointcloud-io：纯几何与点云 IO（PCD/BIN 解析、PCA 自动拟合、标定相机投影、点云着色）
├── apps/
│   ├── server/               # @label-platform/server：Node 24 全栈后端（node:sqlite + 本地 SHA-256 CAS + REST API + 真实/合成种子流）
│   └── workbench/            # @label-platform/workbench：Vue 3 + @scenio/scene-editor 4D/VLA 标注、质检仲裁与治理工作台
├── legacy/
│   └── v1-studio/            # 归档的原单机版源码与测试，供对照参考
├── docs/
│   └── 13-platform-architecture-v2.md  # 本架构与契约设计文档
└── scripts/
    └── check-layers.mjs      # 机器分层依赖守卫（禁止 kernel/pointcloud-io 反向依赖 UI/Three/Server）
```

**机器校验铁律（`scripts/check-layers.mjs`）**：
- `packages/platform-kernel` 严禁依赖 `vue`、`three`、`@scenio/scene-editor/three`、`@scenio/scene-editor/element`、`node:http`、`node:sqlite` 或任何 `apps/*`；确保其 100% 可同时运行在 Node 服务端、Web Worker 与无头测试中。
- `packages/pointcloud-io` 严禁依赖 `vue`、`three` 或 `apps/*`。

---

## 7. 分阶段实施路线图

- **Phase 1（本次落地 — 五层最小完整可运行闭环）**：
  - 完成 Monorepo 工程化改造与机器分层校验；
  - 落地 `@label-platform/kernel` 全套六大领域 Schema、L1 健康熔断与选样漏斗、L2 4D 插值 + Occ/Flow 派生 + 规范即代码门禁引擎、L3 Git-for-Data Commit/三方合并/时空防泄露发布、L4 快慢双闭环回流、L5 本体注册/派单租约/盲测计分；
  - 落地 `@label-platform/server` SQLite + 本地 CAS 持久化 API 服务与多场景种子库（含 `public/data/000970.pcd` 真实激光雷达场景）；
  - 落地 `@label-platform/workbench` 基于 `<scene-editor up-axis="z">` + 叠加层 + 业务插件 + AI 工具执行器的五层联动工作台，并通过全套单测与集成验证。
- **Phase 2（离线大模型推理与分布式计算对接）**：
  - 将 L2 预标接口与 Ray/K8s 上的真实离线 4D 检测/跟踪模型、3DGS 重建容器与 VLM 服务通过异步任务队列（Temporal / Redis Streams）对接；接入 MCAP/Lance 分片流式读取。
- **Phase 3（大规模多租户与车云 OTA 联动）**：
  - 引入供应商多租户 RBAC 隔离、对象存储签名直传、H3 全球地理网格索引库以及车端动态触发器配置中心下发接口。

---

## 8. 主流自动驾驶标注平台架构对标与前端四象限演进

### 8.1 五层能力对标：已有基座 vs. 增量吸收点

| 架构域 | 当前 v2.0 已有能力 | 主流平台最值得吸收的增量设计 |
|---|---|---|
| **① 数据接入与存储** | 原始流只读零拷贝、不可变 `calib_id` 绑定、可版本化 `AnnotationCommit` 覆盖层、SHA-256 CAS | **异步传感器时间同步模型 (`SensorSyncFrame`)**：实测 Argoverse 2 9 路相机首帧存在 5–42 ms 相位偏移，必须记录各传感器原始时间戳并支持基于 `egoPose` 的运动补偿；同一段原始 Clip 在重标定产生新 `calib_id` 后可挂载平行覆盖层而不复制原件。 |
| **② 标注资产** | SemVer 不可变 `OntologySpec` + 模型注册表 | **声明式 `ProjectProfile` 配置包**：将 `gateEngine.ts` 中硬编码的离地高度、置信度、航向跳变与自动放行阈值抽离为 `Ontology + GatePolicy + SensorLayout + PrelabelMapping` 配置包，真正做到“换项目只换配置”。 |
| **③ 标注引擎** | 4D 对象中心模型 `DynamicTrack4D`（`trackId` + 稀疏关键帧 + 生命周期 + 静态车道拓扑） | **同一 `trackId` 联合挂载 3D 与多路相机 2D 几何**：每个对象支持三种 2D 来源态——`projected`（3D 自动投影）/ `projected_plus_offset`（畸变边缘微调）/ `vision_only`（百米外无激光点纯视觉目标），默认 3D 为单一事实源。 |
| **④ 任务与质量** | 工作单元 `WorkTask`、TTL 租约、驳回新 `attempt`、金标盲测字段、双时态审计 | **长 Clip 时间切片（带 Overlap 帧缝合）+ 任务域拆单并行**；**双标盲评共识指标**（BEV 旋转框 IoU、检测 F1、Cohen's κ）；**标注员分维度能力画像驱动动态抽检率**（熟练员低抽检、新人高抽检）。 |
| **⑤ 交付与回流** | `DatasetRelease` 四元组锁定、`GeoCell × TripId` 时空防泄露、L4 双速闭环 | **ASAM OpenLABEL 1.0 作为对外交换真值源**（下游 COCO / KITTI / nuScenes / VLA JSONL 均为无状态适配器）；**返修差量导出 `Diff(auto/prelabel, verified/main)`**，直接将 accepted / modified / rejected / human_added 差量样本回流再训离线教师预标模型。 |

### 8.2 前端四象限切分（独立可嵌入，2D 与 3D 分开迭代）

目标前端包切分为四个职责正交的独立模块：

```text
packages/
├── geometry-kernel/     # 【几何内核】零 DOM / 零 Three / 可入 Web Worker
│                        #   3D OBB、2D 多边形、多路相机畸变投影/反投影、2D CSR 网格、PCA 拟合、聚类吸附
├── annotator-core/      # 【交互状态机 + 协作同步层】零框架 (TS 纯逻辑)
│                        #   统一快捷键层、工具状态机、CommandOp Undo/Redo 栈、乐观同步队列与实体级三方合并
├── annotator-3d/        # 【3D/4D 可嵌入标注器】封装 @scenio/scene-editor (<scene-editor up-axis="z">)
│                        #   GPU Shader 点云叠加层、合批轨迹、Z 剖切 / 3D 测距 / 残差图钉插件
└── annotator-2d/        # 【2D 多路环视可嵌入标注器】独立 Canvas2D / WebGL 引擎
                         #   支持 6/7/9/11 路相机宫格与 2D 框/多边形/车道线编辑
```

- `annotator-3d` 与 `annotator-2d` **互不依赖**，双方仅订阅同一个 `annotator-core` 实例的 `trackId` 选中态、帧游标和 `CommandOp` 事件流，既支持分开迭代，又能嵌入任意宿主框架。

### 8.3 第一性原理反向取舍

1. **采用「TTL 乐观租约 + 不可变 `CommandOp` 日志 + 实体级三方合并（冲突进仲裁）」，而非重型实时 CRDT（如 Yjs）**：自动驾驶标注是工作单元租约制，无多人同时抢拖同一个 3D 框的刚需；CRDT 的字段级无语义合并容易合成违反物理约束的脏框（例如“卡车尺寸的行人”），且带来 Tombstone 内存开销。
2. **渲染与交互分开迭代，但底层实体库绝不拆成两套**：2D 与 3D 共享同一 `trackId` 与 `AnnotationCommit` 版本库，避免跨模态 ID 漂移与重复标注。

### 8.4 核心度量收敛原则（三项黄金指标）

在闭环跑通与早期迭代阶段，度量面板只收敛于三项直接反映生产效率与质量的硬指标，界面美化放到最后：

1. **每帧有效耗时（`effectiveSecPerFrame`，s/帧）**：实际处于人工交互/复核会话内的累计有效时长 ÷ 已审核帧总数，直接度量人机协同提效。
2. **返修率（`reworkRate`，%）**：**已提交复核**的任务中，发生过 QA 驳回并进入返修（`attempt > 1`）的任务占比，直接度量标注规范清晰度与首次通过质量；分母不含尚未开始处理的 `queued` 积压任务，避免积压量稀释该指标。
3. **一致性（`consistencyScore`，BEV 旋转框 IoU / 检测 F1 / 类别 Cohen's κ）**：预标与终审真值（或双标/金标样本）之间的空间重合度、检出一致率与类别一致性。

### 8.5 闭环度量与返修差量回流的落地映射（v2.0 Phase 1.5）

上述 8.4 的三项指标与“Diff 回流再训”已在内核、服务端与工作台闭环落地，而非仅停留在设计稿：

| 能力 | 代码落点 | 说明 |
|---|---|---|
| 预标复核状态机 | `schema.ts` (`PrelabelReviewState`) / `world4d.ts` (`REVIEW_PRELABEL_TRACK`) | 轨迹级 `reviewState: pending / accepted / modified / rejected`；`rejected` 轨迹不再物化进真值框、不计入自动质检；人工编辑 `human_edit` 自动落为 `modified`。 |
| 旋转框 BEV IoU | `metrics.ts` (`orientedRectBevIoU`) | Sutherland–Hodgman 凸多边形裁剪求精确交集，0°/45°/90° 有解析解单测。 |
| 一致性综合分 | `metrics.ts` (`computeSnapshotConsistency`) | `0.5·meanBevIoU + 0.3·detectionF1 + 0.2·max(0,κ)`；同 `trackId` 优先、其余贪心最大 IoU 匹配（阈值 0.3）。 |
| 返修差量抽取 | `metrics.ts` (`extractCorrectionDiff`) | `Diff(auto/prelabel, verified/main)` 输出 `accepted / modified / rejected / human_added` 及 `Δ中心 / Δyaw / BEV IoU`。 |
| 回流再训注册 | `orchestrator.ts` (`runFeedbackRetrainFromDiffs`) | 汇总有差量的 Clip 生成不可变 `PrelabelFeedbackBatch`，注册下一版 `teacher_4d` 模型（`immutableDigest` 由差量哈希派生）并写 `flywheel_feedback` 审计。 |
| 重跑预标注 | `orchestrator.ts` (`runPrelabelForClip`) | 用最新教师模型重跑原 Clip；重开同一 `WorkTask` 时沿用已累计的 `activeDurationMs / framesReviewedCount / attempt / reviewHistory`，三项指标不因飞轮回流而清零。 |
| 三项核心度量 | `orchestrator.ts` (`getCoreLoopMetrics`) / `App.vue` / `FlywheelGovernanceView.vue` | 顶部状态条与飞轮治理页 KPI 只保留这三项；`pendingPrelabelTracks` 与 `feedbackBatchesCount` 作为辅助计数。 |
| REST 接口 | `apps/server` → `POST /api/clips/:clipId/prelabel`、`POST /api/flywheel/retrain-prelabel` | 响应附带最新 `coreMetrics` / `bootstrap`；`feedback_batches` 表随 SQLite 一同持久化。 |
| 工作台交互 | `StudioRightPanel.vue` / `SceneViewport4D.vue` | 选中轨迹支持 `A` 接受 / `X` 拒绝 / 人工拖拽即 `modified`；`tracks` 面板可一键“重跑预标注”。 |
