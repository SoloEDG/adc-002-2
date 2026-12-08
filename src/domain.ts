import { bytesToHex, IncrementalUtf8Decoder, type DecodeEvent, type Utf8Error } from './utf8.ts'

export type ParsedRecord = { type: string; [key: string]: unknown }

export interface TraceRow {
  /** 切片在字节流中的起始绝对偏移（切片边界） */
  offset: number
  /** 本切片包含的原始字节（十六进制） */
  sliceHex: string
  /** 本切片字节数 */
  bytes: number
  /** 切片处理前暂存区内容（十六进制） */
  pendingBefore: string
  /** 切片处理后暂存区内容（十六进制） */
  pendingAfter: string
  /** 解码器/行缓冲状态 */
  state: string
  /** 本切片输出摘要 */
  output: string
}

export interface ParseResult {
  records: ParsedRecord[]
  trace: TraceRow[]
  /** 字节级解码事件：每个原始字节一条 */
  decodeEvents: DecodeEvent[]
  /** 已成功解码出的全部文本（不含未完成前缀，也不会出现 U+FFFD） */
  decoded: string
  error: string | null
  /** 结构化错误，含回到字节流的绝对偏移 */
  utf8Error: Utf8Error | null
  /** 输入结束时残留的未完成字符前缀（截断时） */
  truncatedPrefix: number[]
  /** 参与解析的字节总数 */
  totalBytes: number
}

export const sampleInput =
  '{"type":"hello","text":"温度\\n🌡️"}\n{"type":"metric","value":23.4,"unit":"C"}\n{"type":"close","ok":true}\n'

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) {
    out.set(chunk, cursor)
    cursor += chunk.length
  }
  return out
}

/**
 * 核心解析入口：按给定切片大小切分原始字节流，逐片做增量 UTF-8 解码，
 * 再按换行切出 JSON Lines 记录。
 *
 * 任何一步出错都立即停止并返回：已完成的前序记录、已解码文本与全部轨迹
 * 原样保留，不会被后续结果覆盖。
 */
export function parseByteStream(stream: Uint8Array, chunkSize: number): ParseResult {
  const size = Math.max(1, Math.floor(chunkSize))
  const decoder = new IncrementalUtf8Decoder()
  const records: ParsedRecord[] = []
  const trace: TraceRow[] = []
  let lineBuffer = ''
  let decoded = ''
  let error: string | null = null
  let utf8Error: Utf8Error | null = null

  const boundaryCount = Math.ceil(stream.length / size)

  for (let index = 0; index < boundaryCount; index += 1) {
    const offset = index * size
    const slice = stream.slice(offset, Math.min(stream.length, offset + size))
    const pendingBefore = decoder.hasPending ? bytesToHex(decoder.pending) : ''

    const { text, error: decodeError } = decoder.decode(slice)
    decoded += text
    lineBuffer += text
    const lines = lineBuffer.split('\n')
    lineBuffer = lines.pop() ?? ''
    let recordError: string | null = null

    for (const line of lines) {
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line) as ParsedRecord)
      } catch (caught) {
        recordError = `byte ${offset}: invalid JSON record: ${caught instanceof Error ? caught.message : 'parse failed'}`
        break
      }
    }

    const pendingAfter = decoder.hasPending ? bytesToHex(decoder.pending) : ''
    const state = decodeError
      ? 'ERROR / decode failed'
      : recordError
        ? 'ERROR / bad record'
        : pendingAfter
          ? 'CONTINUE / pending bytes buffered'
          : lineBuffer
            ? 'CONTINUE / line buffered'
            : 'RECORD BOUNDARY'
    const output = decodeError
      ? decodeError.message
      : recordError
        ? recordError
        : records.length
          ? `${records.length} records, +${[...text].length} chars`
          : `+${[...text].length} chars, no complete record`

    trace.push({
      offset,
      sliceHex: bytesToHex(slice),
      bytes: slice.length,
      pendingBefore,
      pendingAfter,
      state,
      output,
    })

    if (decodeError) {
      utf8Error = decodeError
      error = decodeError.message
      return {
        records,
        trace,
        decodeEvents: [...decoder.events],
        decoded,
        error,
        utf8Error,
        truncatedPrefix: [...decoder.pending],
        totalBytes: stream.length,
      }
    }
    if (recordError) {
      error = recordError
      return {
        records,
        trace,
        decodeEvents: [...decoder.events],
        decoded,
        error,
        utf8Error,
        truncatedPrefix: [],
        totalBytes: stream.length,
      }
    }
  }

  // 输入结束：残留前缀必须报告截断，而不是替换字符
  const { error: tailError } = decoder.finish()
  if (tailError) {
    utf8Error = tailError
    error = tailError.message
  } else if (lineBuffer.trim()) {
    error = `truncated final record at byte ${stream.length}: "${lineBuffer}"`
  }

  trace.push({
    offset: stream.length,
    sliceHex: '',
    bytes: 0,
    pendingBefore: decoder.hasPending ? bytesToHex(decoder.pending) : '',
    pendingAfter: decoder.hasPending ? bytesToHex(decoder.pending) : '',
    state: error ? (utf8Error ? 'TRUNCATED / pending prefix' : 'TRUNCATED / final record') : 'END / clean',
    output: error ?? `${records.length} records complete`,
  })

  return {
    records,
    trace,
    decodeEvents: [...decoder.events],
    decoded,
    error,
    utf8Error,
    truncatedPrefix: utf8Error ? [...decoder.pending] : [],
    totalBytes: stream.length,
  }
}

/** 字符串便捷入口（UI 正常输入路径） */
export function parseChunks(input: string, chunkSize: number): ParseResult {
  return parseByteStream(new TextEncoder().encode(input), chunkSize)
}

/** 显式切片列表入口，允许切片落在多字节字符内部（含四字节字符中途截断） */
export function parseSlices(chunks: Uint8Array[]): ParseResult {
  const stream = concatBytes(chunks)
  const decoder = new IncrementalUtf8Decoder()
  const records: ParsedRecord[] = []
  const trace: TraceRow[] = []
  let lineBuffer = ''
  let decoded = ''
  let error: string | null = null
  let utf8Error: Utf8Error | null = null
  let offset = 0

  for (const slice of chunks) {
    const pendingBefore = decoder.hasPending ? bytesToHex(decoder.pending) : ''
    const { text, error: decodeError } = decoder.decode(slice)
    decoded += text
    lineBuffer += text
    const lines = lineBuffer.split('\n')
    lineBuffer = lines.pop() ?? ''
    let recordError: string | null = null

    for (const line of lines) {
      if (!line.trim()) continue
      try {
        records.push(JSON.parse(line) as ParsedRecord)
      } catch (caught) {
        recordError = `byte ${offset}: invalid JSON record: ${caught instanceof Error ? caught.message : 'parse failed'}`
        break
      }
    }

    trace.push({
      offset,
      sliceHex: bytesToHex(slice),
      bytes: slice.length,
      pendingBefore,
      pendingAfter: decoder.hasPending ? bytesToHex(decoder.pending) : '',
      state: decodeError
        ? 'ERROR / decode failed'
        : recordError
          ? 'ERROR / bad record'
          : decoder.hasPending
            ? 'CONTINUE / pending bytes buffered'
            : lineBuffer
              ? 'CONTINUE / line buffered'
              : 'RECORD BOUNDARY',
      output: decodeError
        ? decodeError.message
        : recordError
          ? recordError
          : records.length
            ? `${records.length} records, +${[...text].length} chars`
            : `+${[...text].length} chars, no complete record`,
    })

    if (decodeError) {
      utf8Error = decodeError
      error = decodeError.message
      return {
        records,
        trace,
        decodeEvents: [...decoder.events],
        decoded,
        error,
        utf8Error,
        truncatedPrefix: [...decoder.pending],
        totalBytes: stream.length,
      }
    }
    if (recordError) {
      error = recordError
      return {
        records,
        trace,
        decodeEvents: [...decoder.events],
        decoded,
        error,
        utf8Error,
        truncatedPrefix: [],
        totalBytes: stream.length,
      }
    }
    offset += slice.length
  }

  const { error: tailError } = decoder.finish()
  if (tailError) {
    utf8Error = tailError
    error = tailError.message
  } else if (lineBuffer.trim()) {
    error = `truncated final record at byte ${stream.length}: "${lineBuffer}"`
  }

  trace.push({
    offset: stream.length,
    sliceHex: '',
    bytes: 0,
    pendingBefore: decoder.hasPending ? bytesToHex(decoder.pending) : '',
    pendingAfter: decoder.hasPending ? bytesToHex(decoder.pending) : '',
    state: error ? (utf8Error ? 'TRUNCATED / pending prefix' : 'TRUNCATED / final record') : 'END / clean',
    output: error ?? `${records.length} records complete`,
  })

  return {
    records,
    trace,
    decodeEvents: [...decoder.events],
    decoded,
    error,
    utf8Error,
    truncatedPrefix: utf8Error ? [...decoder.pending] : [],
    totalBytes: stream.length,
  }
}

export function partitionSignature(input: string, sizes: number[]): string {
  return sizes
    .map((size) => {
      const result = parseChunks(input, size)
      return result.error ?? JSON.stringify(result.records)
    })
    .join('|')
}

/* ------------------------------------------------------------------ */
/* 三种切分对比：一次输入 / 每字节输入 / 四字节字符内部截断             */
/* ------------------------------------------------------------------ */

export type ScenarioId = 'one-shot' | 'per-byte' | 'cut-inside-4byte'

export interface ScenarioResult {
  id: ScenarioId
  label: string
  /** 实际使用的切片边界（字节偏移），保留轨迹用 */
  boundaries: number[]
  result: ParseResult
}

export interface ScenarioComparison {
  scenarios: ScenarioResult[]
  /** 已完成的前序记录在三种切分下是否逐项一致 */
  recordsAgree: boolean
  /** 错误信息是否一致（含错误偏移；合法流时均为 null） */
  errorAgrees: boolean
  /** 已解码文本是否一致 */
  decodedAgrees: boolean
}

/**
 * 在字节流中找到第一个四字节字符（F0–F4 前导）并在其内部切开。
 * 找不到时退化为最后一个多字节字符的内部切分；再找不到则报告不可用。
 */
export function findFourByteCut(stream: Uint8Array): { at: number; prefixLen: number } | null {
  for (let i = 0; i < stream.length; i += 1) {
    const byte = stream[i]
    if (byte >= 0xf0 && byte <= 0xf4) {
      // 在第 2、3 个字节之间切开：前缀包含前 2 个字节，续字节留在下一片
      return { at: i + 2, prefixLen: 2 }
    }
  }
  for (let i = 0; i < stream.length; i += 1) {
    const byte = stream[i]
    if (byte >= 0xc2 && byte <= 0xef && i + 1 < stream.length) {
      return { at: i + 1, prefixLen: 1 }
    }
  }
  return null
}

export function compareScenarios(stream: Uint8Array): ScenarioComparison {
  const oneShot = parseByteStream(stream, Math.max(1, stream.length))

  const perByteChunks: Uint8Array[] = []
  for (let i = 0; i < stream.length; i += 1) perByteChunks.push(stream.slice(i, i + 1))
  const perByte = parseSlices(perByteChunks)

  const cut = findFourByteCut(stream)
  let cutResult: ParseResult
  let boundaries: number[]
  if (cut) {
    const left = stream.slice(0, cut.at)
    const right = stream.slice(cut.at)
    cutResult = parseSlices([left, right])
    boundaries = [0, cut.at]
  } else {
    cutResult = parseByteStream(stream, Math.max(1, stream.length))
    boundaries = [0]
  }

  const scenarios: ScenarioResult[] = [
    { id: 'one-shot', label: '一次输入（单一切片）', boundaries: [0], result: oneShot },
    { id: 'per-byte', label: '每字节输入（逐字节切片）', boundaries: perByteChunks.map((_, i) => i), result: perByte },
    {
      id: 'cut-inside-4byte',
      label: cut ? `四字节字符内部截断（边界 @byte ${cut.at}）` : '四字节字符内部截断（样例无四字节字符，退化为整段）',
      boundaries,
      result: cutResult,
    },
  ]

  const baseline = JSON.stringify(oneShot.records)
  const recordsAgree = scenarios.every((scenario) => JSON.stringify(scenario.result.records) === baseline)
  const errorAgrees = scenarios.every((scenario) => scenario.result.error === oneShot.error)
  const decodedAgrees = scenarios.every((scenario) => scenario.result.decoded === oneShot.decoded)

  return { scenarios, recordsAgree, errorAgrees, decodedAgrees }
}

/* ------------------------------------------------------------------ */
/* 历史会话：每次运行保留不可变快照，新结果绝不覆盖旧结果               */
/* ------------------------------------------------------------------ */

export interface HistoryEntry {
  id: number
  at: string
  inputFingerprint: string
  byteLength: number
  chunkSize: number
  result: ParseResult
}

export class SessionHistory {
  private entries: HistoryEntry[] = []
  private sequence = 0

  record(inputFingerprint: string, stream: Uint8Array, chunkSize: number, result: ParseResult): HistoryEntry {
    this.sequence += 1
    const entry: HistoryEntry = {
      id: this.sequence,
      at: new Date().toISOString(),
      inputFingerprint,
      byteLength: stream.length,
      chunkSize,
      // 深拷贝保证历史快照不可变，后续解析无法改写其中的记录/轨迹
      result: structuredClone(result),
    }
    this.entries = [entry, ...this.entries]
    return entry
  }

  list(): readonly HistoryEntry[] {
    return this.entries
  }

  clear(): void {
    this.entries = []
  }

  get size(): number {
    return this.entries.length
  }
}

/** 输入指纹：长度 + 简单 FNV-1a，用于在历史里辨认“修改过的输入” */
export function fingerprint(stream: Uint8Array): string {
  let hash = 0x811c9dc5
  for (const byte of stream) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193)
  }
  return `${stream.length}B/0x${(hash >>> 0).toString(16).padStart(8, '0')}`
}
