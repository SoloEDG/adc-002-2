// 手写的增量式 UTF-8 解码器（fatal 语义，绝不产出 U+FFFD 替换字符）。
//
// 设计要点：
// 1. 接受任意字节切片，多字节字符可以跨切片到达；未完成的字节暂存在 pending 中。
// 2. 非法续字节（10xxxxxx 缺失/错位）在“第一个出错字节”的绝对偏移处报错。
// 3. 输入结束时若仍有残留前缀，finish() 报告 truncated，而不是吐出替换字符。
// 4. 每个字节都留下事件轨迹，记录原始字节、绝对偏移与暂存区变化。

export type Utf8ErrorKind =
  | 'invalid-lead'
  | 'invalid-continuation'
  | 'overlong'
  | 'out-of-range'
  | 'truncated'

export interface Utf8Error {
  kind: Utf8ErrorKind
  /** 出错字节在完整字节流中的绝对偏移；截断时为残留前缀的首字节偏移 */
  offset: number
  /** 出错字节的值；截断时为残留前缀的首字节 */
  byte: number
  message: string
}

export type DecodeAction = 'accept' | 'buffer' | 'flush' | 'error'

export interface DecodeEvent {
  /** 该字节在完整字节流中的绝对偏移 */
  offset: number
  /** 原始字节值 */
  byte: number
  /** accept=ASCII 直接输出；buffer=进入暂存区；flush=多字节字符完成；error=出错 */
  action: DecodeAction
  /** 处理完该字节后暂存区的十六进制内容（空串表示无暂存） */
  pending: string
  /** 该字节触发输出的字符（若有） */
  emitted: string
}

export function toHex(byte: number): string {
  return byte.toString(16).padStart(2, '0')
}

export function bytesToHex(bytes: Uint8Array | readonly number[]): string {
  return Array.from(bytes).map(toHex).join(' ')
}

interface LeadSpec {
  remaining: number
  value: number
  min: number
}

function leadSpec(byte: number): LeadSpec {
  if (byte < 0xe0) return { remaining: 1, value: byte & 0x1f, min: 0x80 }
  if (byte < 0xf0) return { remaining: 2, value: byte & 0x0f, min: 0x800 }
  return { remaining: 3, value: byte & 0x07, min: 0x10000 }
}

export class IncrementalUtf8Decoder {
  private pendingBytes: number[] = []
  private pendingStart = 0
  private cursor = 0
  private remaining = 0
  private codepoint = 0
  private minCodepoint = 0
  private failed = false
  readonly events: DecodeEvent[] = []

  /** 已消费的字节数（等于完整流中的下一个绝对偏移） */
  get offset(): number {
    return this.cursor
  }

  /** 当前暂存的未完成字符字节（副本） */
  get pending(): readonly number[] {
    return this.pendingBytes
  }

  /** 暂存前缀首字节在完整流中的绝对偏移 */
  get pendingStartOffset(): number {
    return this.pendingStart
  }

  get hasPending(): boolean {
    return this.pendingBytes.length > 0
  }

  reset(): void {
    this.pendingBytes = []
    this.pendingStart = 0
    this.cursor = 0
    this.remaining = 0
    this.codepoint = 0
    this.minCodepoint = 0
    this.failed = false
    this.events.length = 0
  }

  private pushEvent(offset: number, byte: number, action: DecodeAction, emitted: string): void {
    this.events.push({
      offset,
      byte,
      action,
      pending: this.pendingBytes.length ? bytesToHex(this.pendingBytes) : '',
      emitted,
    })
  }

  /**
   * 送入一个字节切片。返回已输出文本与（可能的）致命错误。
   * 出错后立即停止：已输出文本与已完成记录由调用方保留，解码器状态冻结。
   */
  decode(chunk: Uint8Array): { text: string; error: Utf8Error | null } {
    let text = ''
    for (const byte of chunk) {
      const pos = this.cursor++

      if (this.remaining === 0) {
        if (byte < 0x80) {
          const char = String.fromCharCode(byte)
          text += char
          this.pushEvent(pos, byte, 'accept', char)
          continue
        }

        // 0x80–0xBF：没有前导字节却出现续字节
        if (byte < 0xc0) {
          this.failed = true
          this.pushEvent(pos, byte, 'error', '')
          return {
            text,
            error: {
              kind: 'invalid-continuation',
              offset: pos,
              byte,
              message: `byte ${pos}: stray continuation byte 0x${toHex(byte)} outside a multi-byte sequence`,
            },
          }
        }

        // 0xF8–0xFF：不可能成为合法前导字节
        if (byte >= 0xf8) {
          this.failed = true
          this.pushEvent(pos, byte, 'error', '')
          return {
            text,
            error: {
              kind: 'invalid-lead',
              offset: pos,
              byte,
              message: `byte ${pos}: invalid UTF-8 lead byte 0x${toHex(byte)}`,
            },
          }
        }

        const spec = leadSpec(byte)
        this.remaining = spec.remaining
        this.codepoint = spec.value
        this.minCodepoint = spec.min
        this.pendingStart = pos
        this.pendingBytes = [byte]
        this.pushEvent(pos, byte, 'buffer', '')
        continue
      }

      // 正在组装多字节字符：下一个字节必须是 10xxxxxx
      if ((byte & 0xc0) !== 0x80) {
        this.pendingBytes.push(byte)
        this.failed = true
        this.pushEvent(pos, byte, 'error', '')
        return {
          text,
          error: {
            kind: 'invalid-continuation',
            offset: pos,
            byte,
            message:
              `byte ${pos}: expected continuation byte (10xxxxxx) for sequence started at byte ${this.pendingStart}, ` +
              `but found 0x${toHex(byte)}`,
          },
        }
      }

      this.codepoint = (this.codepoint << 6) | (byte & 0x3f)
      this.remaining -= 1
      this.pendingBytes.push(byte)

      if (this.remaining > 0) {
        this.pushEvent(pos, byte, 'buffer', '')
        continue
      }

      // 序列收集完成，做合法性校验
      const start = this.pendingStart
      const first = this.pendingBytes[0]

      if (this.codepoint < this.minCodepoint) {
        this.failed = true
        this.pushEvent(pos, byte, 'error', '')
        return {
          text,
          error: {
            kind: 'overlong',
            offset: start,
            byte: first,
            message: `byte ${start}: overlong UTF-8 sequence ${bytesToHex(this.pendingBytes)} encodes U+${this.codepoint.toString(16).toUpperCase().padStart(4, '0')}`,
          },
        }
      }

      if (this.codepoint > 0x10ffff || (this.codepoint >= 0xd800 && this.codepoint <= 0xdfff)) {
        this.failed = true
        this.pushEvent(pos, byte, 'error', '')
        return {
          text,
          error: {
            kind: 'out-of-range',
            offset: start,
            byte: first,
            message: `byte ${start}: sequence ${bytesToHex(this.pendingBytes)} encodes invalid Unicode scalar U+${this.codepoint.toString(16).toUpperCase().padStart(4, '0')}`,
          },
        }
      }

      const char = String.fromCodePoint(this.codepoint)
      text += char
      this.pushEvent(pos, byte, 'flush', char)
      this.pendingBytes = []
    }

    return { text, error: null }
  }

  /**
   * 声明输入结束。若暂存区仍有未完成前缀，报告 truncated；
   * 不输出任何替换字符。
   */
  finish(): { error: Utf8Error | null } {
    if (this.failed) return { error: null }
    if (this.remaining > 0 || this.pendingBytes.length > 0) {
      return {
        error: {
          kind: 'truncated',
          offset: this.pendingStart,
          byte: this.pendingBytes[0],
          message:
            `byte ${this.pendingStart}: truncated UTF-8 sequence ${bytesToHex(this.pendingBytes)} at end of input, ` +
            `${this.remaining} continuation byte(s) missing`,
        },
      }
    }
    return { error: null }
  }
}
