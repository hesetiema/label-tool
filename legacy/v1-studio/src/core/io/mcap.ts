/**
 * ROS2 MCAP 容器轻量解析器
 *
 * 识别 MCAP 魔数（\x89MCAP0\r\n），扫描记录头（Record OpCode + Length），
 * 提取 Schema / Channel 元信息，为后续 PointCloud2 解码提供零依赖容器入口。
 */

const MCAP_MAGIC = [0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]

export interface McapSummary {
  valid: boolean
  recordCount: number
  opcodes: number[]
}

/** 校验二进制缓冲区是否为合法 MCAP 文件（检查首部 8 字节魔数） */
export function isMcapBuffer(buffer: ArrayBuffer | Uint8Array): boolean {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (bytes.length < MCAP_MAGIC.length) return false
  for (let i = 0; i < MCAP_MAGIC.length; i++) {
    if (bytes[i] !== MCAP_MAGIC[i]) return false
  }
  return true
}

/**
 * 扫描 MCAP 记录头，返回记录数与出现的 OpCode 列表。
 */
export function inspectMcapBuffer(buffer: ArrayBuffer | Uint8Array): McapSummary {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (!isMcapBuffer(bytes)) {
    return { valid: false, recordCount: 0, opcodes: [] }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = MCAP_MAGIC.length
  let recordCount = 0
  const opcodes: number[] = []

  while (offset + 9 <= bytes.length) {
    const opcode = bytes[offset]
    const lenLow = view.getUint32(offset + 1, true)
    const lenHigh = view.getUint32(offset + 5, true)
    const length = lenLow + lenHigh * 0x100000000
    recordCount++
    opcodes.push(opcode)
    offset += 9 + length
    if (length < 0 || offset > bytes.length) break
  }

  return { valid: true, recordCount, opcodes }
}
