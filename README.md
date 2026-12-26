# AD AI Label Platform v2.0

基于第一性原理五层闭环架构与 [`@scenio/scene-editor`](https://github.com/hesetiema/scene-studio) 构建的 **自动驾驶 4D + 端到端/VLA 智能标注与数据飞轮平台**。

完整架构与六大领域数据契约设计见：[docs/13-platform-architecture-v2.md](docs/13-platform-architecture-v2.md)。

---

## 1. 核心架构亮点（L1–L5）

- **L1 接入健康门禁与 L1.5 挖掘分流漏斗**：绑定不可变 `calib_id` 并在线检测动态外参漂移（超阈值自动熔断隔离），PII 脱敏合规隔离；通过主动学习不确定性 + VLM 语义检索 + 余弦去重，将 100% 原始流分流为 **1%~5% 待精标池** 与 **80%+ 自监督/世界模型预训练流**，避免盲目跑 3DGS 导致算力爆炸。
- **L2 4D 世界单一事实源（SSOT）+ 规范即代码门禁**：以连续 `WorldState4D`（稀疏关键帧轨迹 + 遮挡生命周期 + 3D 静态车道/信号灯拓扑）为唯一真相源，确定性派生 **3D Occupancy** 与 **Scene Flow**；自动门禁校验几何尺寸、4D 动力学、跨任务一致性与 **VLA 转向/加速度符号及实体锚定**；高置信样本免标短路入库，人工精修提交后**强制二次过门禁**。
- **`@scenio/scene-editor@0.9.0` 深度驱动 4D 工作台**：
  - 原生 `<scene-editor up-axis="z" history="external">` 承载右手 Z-up 4D 空间，旋转模式锁死 Z 轴航向角，切帧走 `syncObjectTransform` + `CustomObjectHandle.update` 零几何重建；
  - `ThreeRuntime.overlayRoot` 隔离挂载激光雷达点云（支持真实 `.pcd` 与程序化多帧扫描）、跨帧 4D 轨迹线、3D 车道线、派生 Occupancy 体素与光流箭头；
  - 内置 `createAnnotationPlugin`（投射 3D 残差问题锚点卡片）、`createClippingPlugin`（Z 轴高度剖切）、`createMeasurePlugin`（3D 空间测距）及 `createSceneToolExecutor`（12 项 Zod 场景工具原子事务）。
- **L3 Git-for-Data 与时空防泄露发布**：SHA-256 内容寻址 `AnnotationCommit` + CAS 快照去重、三方 `CommandOp` 合并、四元组锁定（`clip_id + commit_hash + ontology_version + calib_id`），以及基于 **`GeoCell（含邻域缓冲）× TripId`** 的时空硬隔离防火墙。
- **L4 双速闭环与 L5 横切治理**：评测失败切片同时触发**小时级云端存量湖提权补标（快闭环）**与**车端 OTA 动态触发器合成（慢闭环）**；内置 SemVer 本体注册表、TTL 任务租约、QA 仲裁驳回 Attempt 流转、FinOps 成本账本与双时态血缘审计。
- **预标复核与返修差量回流闭环**：工作台支持对教师预标轨迹逐条 **接受 (A) / 修改贴合 / 拒绝 (X)** 复核，拒绝的误检不进真值也不触发门禁；仲裁合入 `verified/main` 后提取 `Diff(auto/prelabel, verified/main)` 的 accepted / modified / rejected / human_added 差量，注册新版不可变教师模型（v3.5+）并可一键重跑预标验证闭环。
- **三项核心度量收敛**：状态条与飞轮页只保留直接反映生产效率与质量的硬指标——**每帧有效耗时**（累计有效时长 ÷ 已审核帧数）、**返修率**（已提交任务中 `attempt > 1` 的占比）、**一致性**（旋转 BEV 框 IoU · 检测 F1 · 类别 Cohen's κ 综合分），口径与落地映射见 [docs/13 §8.4–8.5](docs/13-platform-architecture-v2.md)。

---

## 2. Monorepo 目录结构

```text
├── packages/
│   ├── platform-kernel/      # @label-platform/kernel：零 DOM / 零 Three 同构五层内核
│   └── pointcloud-io/        # @label-platform/pointcloud-io：PCD/BIN 解析、2D PCA 拟合、相机重投影
├── apps/
│   ├── server/               # @label-platform/server：Node 24 (node:sqlite + 本地 SHA-256 CAS + REST API)
│   └── workbench/            # @label-platform/workbench：Vue 3 + @scenio/scene-editor 五层联动工作台
├── tests/                    # 内核、点云/FakeRuntime 无头桥接与 SQLite+HTTP E2E 测试套件
├── docs/
│   └── 13-platform-architecture-v2.md
└── legacy/
    └── v1-studio/            # 归档的旧版单机教学源码
```

---

## 3. 快速启动与全链路验证

```bash
# 1. 启动 Node 24 SQLite + SHA-256 CAS 后端服务 (http://127.0.0.1:8787)
pnpm dev:server

# 2. 启动前端 4D+VLA 工作台 (http://127.0.0.1:5173，未开后端时自动回退本地同构内核)
pnpm dev:workbench

# 3. 一键执行分层依赖守卫 + ESLint + TypeScript 类型检查 + Vitest 测试 + 生产构建
pnpm verify
```
