"""
极简 3D 点云预标注推理服务示例（FastAPI + NDJSON 流式输出）

用法：
  pip install fastapi uvicorn
  uvicorn scripts.prelabel_server:app --host 127.0.0.1 --port 8000

说明：
  本脚本演示如何将外部推理模型（如 MMDetection3D / OpenPCDet / ONNX）
  接入 label-tool 的 NDJSON 预标注协议。每行输出一个 JSON 对象：
  - {"type": "progress", "frameIndex": 0, "total": 1}
  - {"type": "box", "frameIndex": 0, "box": {...}, "confidence": 0.92, "modelTrackId": "m1"}
"""

import json
from typing import AsyncGenerator
from fastapi import FastAPI
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

app = FastAPI(title="label-tool Prelabel Server Example")


class PrelabelRequest(BaseModel):
    frameIndices: list[int] = [0]
    modelName: str = "demo-centerpoint"


async def stream_predictions(req: PrelabelRequest) -> AsyncGenerator[str, None]:
    total = max(1, len(req.frameIndices))
    for idx, frame_idx in enumerate(req.frameIndices):
        yield json.dumps({"type": "progress", "frameIndex": frame_idx, "done": idx + 1, "total": total}) + "\n"
        # 示例：可在此替换为真实模型推理结果
        sample_box = {
            "id": f"pre_{frame_idx}_1",
            "obj_type": "Car",
            "position": {"x": 8.0 + frame_idx * 0.5, "y": 1.5, "z": 0.8},
            "scale": {"x": 4.4, "y": 1.9, "z": 1.6},
            "yaw": 0.0,
        }
        yield json.dumps({
            "type": "box",
            "frameIndex": frame_idx,
            "box": sample_box,
            "confidence": 0.91,
            "modelTrackId": "trk_demo_1",
        }) + "\n"


@app.post("/prelabel")
async def prelabel(req: PrelabelRequest):
    return StreamingResponse(stream_predictions(req), media_type="application/x-ndjson")
