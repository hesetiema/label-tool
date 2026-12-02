# Point Cloud Label Studio 优化路线图（按优先级）

> 本文档对照社区成熟 3D 点云标注工具（SUSTechPOINTS、CVAT 3D、Xtreme1、Segments.ai、Foxglove、Potree），结合本项目「面向学习 + 工程化闭环」的定位，按 **投入产出比与核心体验提升** 划分 P0–P3 四个优先级。

---

## 优先级总览

| 优先级 | 主题 | 核心目标 |
|---|---|---|
| **P0** | 核心标注效率与视觉增强 | 地面滤除、欧式聚类一键生框、EDL 深度着色、工作区模式切换 |
| **P1** | 交互短板补齐与多传感器扩展 | 3D 语义画刷/套索、框内局部聚焦、多帧点云叠加、多路环视相机 |
| **P2** | 格式生态与大规模渲染 | ROS2 MCAP 解析、OpenLABEL 导出、Python 预标注服务模板、八叉树/LOD 流式加载 |
| **P3** | 团队协作与生产化 | Thin Backend Adapter（S3/REST）、快捷键自定义 |

---

## P0：核心标注效率与视觉增强（高性价比 + 高教学价值）

### P0-1 地面点云实时滤除（Ground Removal）
* **痛点**：地面点云占单帧点数的 40%~60%，遮挡低矮障碍物（行人脚部、锥桶、路沿）且干扰视觉。
* **参考工具**：SUSTechPOINTS / Xtreme1。
* **涉及模块**：`src/core/geometry/`、`src/viewer/PointCloudViewer.ts`、`src/components/TopBar.vue` 或外观面板。
* **实现思路**：
  1. 在 `core/geometry/` 实现轻量级 **RANSAC 平面拟合**（或基于网格最低点的坡度滤波），输出地面点掩码 `Uint8Array`。
  2. 在 `PointCloudViewer.ts` 中通过着色器属性或索引过滤，支持「隐藏地面 / 淡化地面 / 正常显示」三态切换。
  3. 同步为 `docs/` 补充一篇地面分割原理小节。
* **验收标准**：6.7 万点真实数据下，地面分割耗时 < 30ms；切换开关实时生效，不影响框选与自动拟合。

### P0-2 点击点云簇一键生框（Click-to-Box）
* **痛点**：当前需「Top 拖底面 + Side 调高度 + `Shift+F` 拟合」，重复标注车辆/行人时操作步数多。
* **参考工具**：SUSTechPOINTS / Xtreme1。
* **涉及模块**：`src/core/geometry/`、`src/state/`、`src/viewer/PointCloudViewer.ts`。
* **实现思路**：
  1. 新增「智能点选」工具模式：用户在 3D 或 Top 视图点击目标点云。
  2. 基于点击点在非地面点云中执行 **局部半径/体素连通域欧式聚类（Euclidean Clustering）**。
  3. 对聚类结果直接复用现有的 PCA 主方向 + 局部 min/max 拟合逻辑生成初始 `Box3D`，并进入可微调状态。
* **验收标准**：点击真实数据中的独立车辆点云，1 次点击即可生成贴合度较高的 3D 框，支持 `Ctrl+Z` 撤销。

### P0-3 EDL（Eye-Dome Lighting）深度增强着色器
* **痛点**：无纹理或纯色点云在 3D 透视视图中缺乏前后遮挡与立体层次感。
* **参考工具**：Potree / CloudCompare。
* **涉及模块**：`src/viewer/PointCloudViewer.ts`。
* **实现思路**：
  1. 在 Three.js 渲染管线中增加简单的后处理 Pass（或自定义 `ShaderMaterial`），利用深度缓冲邻域差值计算轮廓阴影。
  2. 在外观设置中提供「深度增强（EDL）」开关与强度滑块。
* **验收标准**：开启后车辆、建筑立面轮廓清晰可辨，60fps 帧率无明显下降。

### P0-4 工作区模式切换（Workspace Presets）
* **痛点**：右侧 5 个 Tab（对象 / 标签 / 任务 / VLA / 更多）功能密集，新用户或纯 3D 框标注场景认知负担重。
* **涉及模块**：`src/components/RightPanel.vue`、`src/components/Timeline.vue`、`src/state/`。
* **实现思路**：
  1. 在顶部提供模式切换：**「基础 3D 标注」**（仅对象/标签）、**「4D 时序」**（含时间线/质检）、**「多任务 & VLA」**（全量面板）。
  2. 状态持久化到 `localStorage`，默认进入「基础 3D 标注」或根据 URL 参数（如 `?data=sequence`）自动匹配。
* **验收标准**：切换模式后 UI 精简清晰，不丢失底层数据状态。

---

## P1：交互短板补齐与多传感器扩展

### P1-1 3D 语义分割画刷与套索工具
* **痛点**：目前已支持 SemanticKITTI `.label` 导入与着色，但**无法在界面上直接修改逐点语义标签**。
* **参考工具**：Segments.ai。
* **涉及模块**：`src/core/semantics.ts`、`src/viewer/PointCloudViewer.ts`、`src/components/ToolRail.vue`。
* **实现思路**：
  1. 在 `ToolRail` 增加「语义画刷（球形/屏幕半径）」与「多边形套索」。
  2. 将屏幕空间套索/画刷反投影至点云，批量更新选中点的 `label` 数组（高 16 位保留实例 ID）。
  3. 将点云标签变更接入现有的文档级命令历史（支持 `Ctrl+Z`）。
* **验收标准**：支持对导入的 `.label` 或 PCD 点云进行涂抹改类、撤销/重做，并正确导出。

### P1-2 框内局部聚焦 / 孤立模式（Focus / Isolate）
* **痛点**：精调框边缘时，周边杂点与背景干扰判断。
* **参考工具**：SUSTechPOINTS / CVAT。
* **涉及模块**：`src/viewer/PointCloudViewer.ts`、`src/components/OrthoView.vue`。
* **实现思路**：选中框后按快捷键（如 `F` 或工具栏按钮），临时裁剪视口仅渲染该框外扩 1.5~2 倍范围内的点云，并自动将正交视图中心对齐到该框。

### P1-3 多帧点云叠加（Multi-frame Sweep Accumulation）
* **痛点**：16/32 线稀疏激光雷达单帧点云稀疏，静态目标难以判断尺寸与朝向。
* **参考工具**：Xtreme1 / Segments.ai。
* **涉及模块**：`src/core/sequence/`、`src/viewer/PointCloudViewer.ts`。
* **实现思路**：利用帧间自车位姿（Pose）将前后 $N$ 帧（如 $\pm 2$ 帧）点云变换到当前帧坐标系下叠加渲染，静态点云密度提升 3~5 倍。

### P1-4 多路环视相机投影与鱼眼畸变支持
* **痛点**：目前仅支持单前视相机，无法覆盖 nuScenes 等 6~8 路环视场景。
* **参考工具**：SUSTechPOINTS / Xtreme1。
* **涉及模块**：`src/core/camera/`、`src/components/CameraView.vue`。
* **实现思路**：
  1. 扩展相机配置为数组，支持多路相机网格/切换视图，共用同一套悬停与选中高亮状态。
  2. 在畸变模型中补充 **Kannala-Brandt 鱼眼模型**。

---

## P2：格式生态与大规模渲染

### P2-1 ROS2 MCAP / rosbag 直接解析
* **参考工具**：Foxglove。
* **涉及模块**：`src/adapters/`、`src/workers/`。
* **实现思路**：在 Worker 中引入轻量 MCAP 解析器，直接读取 `sensor_msgs/PointCloud2` 与 `sensor_msgs/CompressedImage` 话题，免去用户预先转 PCD/JPG 的步骤。

### P2-2 OpenLABEL (ASAM) 标准格式导出
* **涉及模块**：`src/core/io/`、`src/adapters/`。
* **实现思路**：在 `conventions.ts` 基础上增加 ASAM OpenLABEL JSON 导出适配器，提升与工业界标准工具链的互通性。

### P2-3 开箱即用的 Python 预标注推理服务示例
* **痛点**：当前预标注已定义好 NDJSON 协议，但缺少配套的真实模型服务示例。
* **涉及模块**：`scripts/`、`docs/`。
* **实现思路**：在 `scripts/` 下提供一份极简 `FastAPI + OpenPCDet/MMDetection3D`（或 ONNX Runtime）推理服务脚本，直接输出符合项目 NDJSON 协议的流式结果。

### P2-4 超大点云八叉树 / LOD 流式加载
* **参考工具**：Potree。
* **涉及模块**：`src/viewer/`、`src/workers/`。
* **实现思路**：针对千万级静态高精地图点云，支持 Potree / COPC 格式的八叉树按视锥体与屏幕像素误差动态流式加载。

---

## P3：团队协作与生产化

### P3-1 可选 Thin Backend Adapter（服务端对接）
* **涉及模块**：`src/ports/`、`src/adapters/`。
* **实现思路**：基于现有的 `ports` 抽象层，提供标准的 REST API + S3/OSS 预签名 URL 适配器模板，支持任务领用、服务端草稿同步与审核流转，保持纯前端模式零依赖的同时打通团队协作。

### P3-2 快捷键自定义与配置导入导出
* **涉及模块**：`src/state/`、`src/components/HelpModal.vue`。
* **实现思路**：将硬编码的快捷键映射表抽离为可配置项，支持用户在设置弹窗中修改并持久化到本地。
