/**
 * ============================================================================
 * Zero-Dependency MCAP0 Binary Container Inspector
 * ============================================================================
 * Supports both:
 *  - Full `.mcap` files: O(1) Footer -> Summary section inspection without scanning the data body.
 *  - Truncated / streaming `.mcap` prefixes: Header + Chunk + MessageIndex linear header scan.
 */

const MCAP_MAGIC = [0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a] // \x89MCAP0\r\n
const utf8Decoder = new TextDecoder('utf-8')

export interface McapSchemaInfo {
  id: number
  name: string
  encoding: string
}

export interface McapChannelInfo {
  id: number
  schemaId: number
  topic: string
  messageEncoding: string
}

export interface McapInspectionSummary {
  validMagic: boolean
  hasFooter: boolean
  profile: string
  library: string
  byteLength: number
  recordCounts: Record<string, number>
  schemas: McapSchemaInfo[]
  channels: McapChannelInfo[]
  chunkCount: number
  messageCount?: number
  startTimeNs?: string
  endTimeNs?: string
}

const OPCODE_NAMES: Record<number, string> = {
  0x01: 'Header',
  0x02: 'Footer',
  0x03: 'Schema',
  0x04: 'Channel',
  0x05: 'Message',
  0x06: 'Chunk',
  0x07: 'MessageIndex',
  0x08: 'ChunkIndex',
  0x09: 'Attachment',
  0x0a: 'AttachmentIndex',
  0x0b: 'Statistics',
  0x0c: 'Metadata',
  0x0d: 'MetadataIndex',
  0x0e: 'SummaryOffset',
  0x0f: 'DataEnd',
}

function checkMagicAt(bytes: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + 8 > bytes.length) return false
  for (let i = 0; i < 8; i++) {
    if (bytes[offset + i] !== MCAP_MAGIC[i]) return false
  }
  return true
}

function readLengthPrefixedString(
  view: DataView,
  bytes: Uint8Array,
  offset: number,
  end: number,
): { value: string; nextOffset: number } {
  if (offset + 4 > end) return { value: '', nextOffset: end }
  const len = view.getUint32(offset, true)
  const start = offset + 4
  const finish = Math.min(end, start + len)
  return {
    value: utf8Decoder.decode(bytes.subarray(start, finish)),
    nextOffset: finish,
  }
}

function parseRecordSection(
  bytes: Uint8Array,
  view: DataView,
  startOffset: number,
  endOffset: number,
  state: {
    profile: string
    library: string
    recordCounts: Record<string, number>
    schemas: McapSchemaInfo[]
    channels: McapChannelInfo[]
    chunkCount: number
    messageCount?: number
    startTimeNs?: string
    endTimeNs?: string
  },
): void {
  let pos = startOffset
  while (pos + 9 <= endOffset) {
    const opcode = bytes[pos]
    const recLenBig = view.getBigUint64(pos + 1, true)
    const recLen = Number(recLenBig)
    const recStart = pos + 9
    const recEnd = recStart + recLen
    if (recLen < 0 || recEnd > endOffset) break

    const name = OPCODE_NAMES[opcode] ?? `0x${opcode.toString(16)}`
    state.recordCounts[name] = (state.recordCounts[name] ?? 0) + 1

    if (opcode === 0x01) {
      // Header: profile(string), library(string)
      const p = readLengthPrefixedString(view, bytes, recStart, recEnd)
      const l = readLengthPrefixedString(view, bytes, p.nextOffset, recEnd)
      state.profile = p.value
      state.library = l.value
    } else if (opcode === 0x03) {
      // Schema: id(u16), name(string), encoding(string), data(bytes)
      if (recStart + 2 <= recEnd) {
        const id = view.getUint16(recStart, true)
        const n = readLengthPrefixedString(view, bytes, recStart + 2, recEnd)
        const enc = readLengthPrefixedString(view, bytes, n.nextOffset, recEnd)
        state.schemas.push({ id, name: n.value, encoding: enc.value })
      }
    } else if (opcode === 0x04) {
      // Channel: id(u16), schema_id(u16), topic(string), message_encoding(string)
      if (recStart + 4 <= recEnd) {
        const id = view.getUint16(recStart, true)
        const schemaId = view.getUint16(recStart + 2, true)
        const topic = readLengthPrefixedString(view, bytes, recStart + 4, recEnd)
        const msgEnc = readLengthPrefixedString(view, bytes, topic.nextOffset, recEnd)
        state.channels.push({
          id,
          schemaId,
          topic: topic.value,
          messageEncoding: msgEnc.value,
        })
      }
    } else if (opcode === 0x06) {
      state.chunkCount++
    } else if (opcode === 0x0b && recStart + 44 <= recEnd) {
      // Statistics: message_count(u64), schema_count(u16), channel_count(u32),
      // attachment_count(u32), metadata_count(u32), chunk_count(u32), start_time(u64), end_time(u64)
      state.messageCount = Number(view.getBigUint64(recStart, true))
      state.chunkCount = Math.max(state.chunkCount, view.getUint32(recStart + 22, true))
      state.startTimeNs = view.getBigUint64(recStart + 26, true).toString()
      state.endTimeNs = view.getBigUint64(recStart + 34, true).toString()
    }

    pos = recEnd
  }
}

/**
 * Inspect an MCAP0 binary buffer. Uses O(1) Footer -> Summary seek when complete,
 * or scans available prefix records when given a partial/truncated capture.
 */
export function inspectMcapBuffer(buffer: ArrayBuffer): McapInspectionSummary {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const validMagic = checkMagicAt(bytes, 0)

  const state: {
    profile: string
    library: string
    recordCounts: Record<string, number>
    schemas: McapSchemaInfo[]
    channels: McapChannelInfo[]
    chunkCount: number
    messageCount?: number
    startTimeNs?: string
    endTimeNs?: string
  } = {
    profile: '',
    library: '',
    recordCounts: {},
    schemas: [],
    channels: [],
    chunkCount: 0,
  }

  if (!validMagic) {
    return {
      validMagic: false,
      hasFooter: false,
      profile: '',
      library: '',
      byteLength: bytes.length,
      recordCounts: {},
      schemas: [],
      channels: [],
      chunkCount: 0,
    }
  }

  // Check trailing magic + Footer (8 bytes magic + 29 bytes Footer record = 37 bytes at end)
  const hasFooter = bytes.length >= 45 && checkMagicAt(bytes, bytes.length - 8)
  if (hasFooter) {
    // Parse only Header at start (first record)
    if (bytes.length > 17 && bytes[8] === 0x01) {
      const hdrLen = Number(view.getBigUint64(9, true))
      parseRecordSection(bytes, view, 8, Math.min(bytes.length, 17 + hdrLen), state)
    }
    // Footer record sits immediately before trailing 8-byte magic: opcode(1)+len(8)+summaryStart(8)+summaryOffsetStart(8)+crc(4) = 29 bytes
    const footerStart = bytes.length - 8 - 29
    if (bytes[footerStart] === 0x02) {
      const summaryStart = Number(view.getBigUint64(footerStart + 9, true))
      if (summaryStart > 0 && summaryStart < footerStart) {
        parseRecordSection(bytes, view, summaryStart, footerStart, state)
      }
    }
  } else {
    // Partial/truncated capture: parse available prefix records cleanly
    parseRecordSection(bytes, view, 8, bytes.length, state)
  }

  return {
    validMagic: true,
    hasFooter,
    profile: state.profile,
    library: state.library,
    byteLength: bytes.length,
    recordCounts: state.recordCounts,
    schemas: state.schemas,
    channels: state.channels,
    chunkCount: state.chunkCount,
    messageCount: state.messageCount,
    startTimeNs: state.startTimeNs,
    endTimeNs: state.endTimeNs,
  }
}
