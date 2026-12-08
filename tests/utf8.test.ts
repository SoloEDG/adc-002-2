import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TextEncoder } from 'node:util'
import {
  compareScenarios,
  findFourByteCut,
  fingerprint,
  parseByteStream,
  parseChunks,
  parseSlices,
  SessionHistory,
} from '../src/domain.ts'
import { bytesToHex, IncrementalUtf8Decoder } from '../src/utf8.ts'

const encoder = new TextEncoder()
const validInput =
  '{"type":"hello","text":"温度\\n🌡️"}\n{"type":"metric","value":23.4,"unit":"C"}\n{"type":"close","ok":true}\n'
const validStream = encoder.encode(validInput)

test('一次输入与每字节输入产出完全相同的记录、文本与错误', () => {
  const oneShot = parseByteStream(validStream, validStream.length)
  const perByte = parseByteStream(validStream, 1)

  assert.equal(oneShot.error, null)
  assert.equal(perByte.error, null)
  assert.equal(perByte.records.length, 3)
  assert.deepEqual(perByte.records, oneShot.records)
  assert.equal(perByte.decoded, oneShot.decoded)
  assert.equal(perByte.decoded, validInput)
  assert.equal(perByte.decoded.includes('�'), false)
})

test('跨切片多字节字符：未完成字节暂存解码器，下一片续接后完整输出', () => {
  const cut = findFourByteCut(validStream)
  assert.ok(cut, '样例包含四字节字符 🌡 (U+1F321)')
  const left = validStream.slice(0, cut.at)
  const right = validStream.slice(cut.at)
  const result = parseSlices([left, right])

  assert.equal(result.error, null)
  assert.equal(result.records.length, 3)
  assert.equal(result.decoded, validInput)

  // 切开的那一行轨迹必须记录暂存区变化：前 2 字节进 pending，续接片以续字节开头
  const boundaryRow = result.trace.find((row) => row.offset === 0)
  assert.ok(boundaryRow)
  assert.equal(boundaryRow.pendingAfter, bytesToHex([validStream[cut.at - 2], validStream[cut.at - 1]]))
  const cutRow = result.trace.find((row) => row.offset === cut.at)
  assert.ok(cutRow)
  assert.equal(cutRow.pendingBefore, boundaryRow.pendingAfter)
  // 第二片前两个字节是四字节序列的续字节，处理后该字符完成
  const firstTwoEvents = result.decodeEvents.filter((event) => event.offset >= cut.at).slice(0, 2)
  assert.deepEqual(firstTwoEvents.map((event) => event.action), ['buffer', 'flush'])
  assert.equal(firstTwoEvents[1].emitted, '🌡')
})

test('四字节字符内部截断：EOF 残留前缀报告 truncated，且不产出替换字符', () => {
  let start = -1
  for (let i = 0; i < validStream.length; i += 1) {
    if (validStream[i] >= 0xf0 && validStream[i] <= 0xf4) {
      start = i
      break
    }
  }
  assert.notEqual(start, -1)
  const truncated = validStream.slice(0, start + 3) // 4 字节只送入前 3 字节
  const result = parseByteStream(truncated, 2)

  assert.ok(result.utf8Error)
  assert.equal(result.utf8Error.kind, 'truncated')
  assert.equal(result.utf8Error.offset, start)
  assert.equal(result.error, result.utf8Error.message)
  assert.deepEqual(result.truncatedPrefix, [0xf0, 0x9f, 0x8c])
  assert.equal(result.decoded.includes('�'), false)

  // 截断发生在第一条记录内部：没有任何完整记录被伪造
  assert.equal(result.records.length, 0)

  // 已完成的字节级事件仍保留，最后一个字节处于 buffer 状态
  const lastEvent = result.decodeEvents.at(-1)
  assert.equal(lastEvent.offset, start + 2)
  assert.equal(lastEvent.action, 'buffer')
  assert.equal(lastEvent.pending, 'f0 9f 8c')
})

test('截断在第二行中间时，已完成的前序记录仍然保留', () => {
  const twoLines = encoder.encode('{"type":"a","n":1}\n{"type":"b","partial":')
  const result = parseByteStream(twoLines, 3)
  assert.equal(result.records.length, 1)
  assert.deepEqual(result.records[0], { type: 'a', n: 1 })
  assert.ok(result.error?.startsWith('truncated final record'))
})

test('非法续字节定位到首个错误字节的绝对偏移，与切块大小无关', () => {
  const prefix = encoder.encode('{"type":"first"}\n{"type":"second","x":"a')
  const strayOffset = prefix.length
  const stream = new Uint8Array(prefix.length + 4)
  stream.set(prefix, 0)
  stream.set([0x80, 0x62, 0x22, 0x7d], strayOffset) // 游离续字节 + b"}

  for (const size of [1, 2, 3, 7, 64]) {
    const result = parseByteStream(stream, size)
    assert.ok(result.utf8Error, `size=${size} 应报告 UTF-8 错误`)
    assert.equal(result.utf8Error.kind, 'invalid-continuation')
    assert.equal(result.utf8Error.offset, strayOffset, `size=${size} 错误偏移必须回到字节流`)
    assert.equal(result.utf8Error.byte, 0x80)
    assert.equal(result.records.length, 1, `size=${size} 前序记录保留`)
    assert.deepEqual(result.records[0], { type: 'first' })
    assert.equal(result.decoded.includes('�'), false)
  }
})

test('多字节序列中途遇到非续字节：错误落在该非续字节的偏移上', () => {
  // E4 BD A0 = 你；把第二个续字节替换成 'X'(0x58)
  const broken = new Uint8Array([0x7b, 0xe4, 0xbd, 0x58, 0x7d])
  const result = parseByteStream(broken, 2)
  assert.ok(result.utf8Error)
  assert.equal(result.utf8Error.kind, 'invalid-continuation')
  assert.equal(result.utf8Error.offset, 3)
  assert.equal(result.utf8Error.byte, 0x58)
})

test('overlong 与代理区码点被拒绝，错误偏移指向序列起点', () => {
  const overlong = new Uint8Array([0xc0, 0xaf]) // U+002F 的两字节过long编码
  const r1 = parseByteStream(overlong, 1)
  assert.equal(r1.utf8Error.kind, 'overlong')
  assert.equal(r1.utf8Error.offset, 0)

  const surrogate = new Uint8Array([0xed, 0xa0, 0x80]) // U+D800
  const r2 = parseByteStream(surrogate, 5)
  assert.equal(r2.utf8Error.kind, 'out-of-range')
  assert.equal(r2.utf8Error.offset, 0)
})

test('compareScenarios：三种切分的记录/解码文本/错误完全一致', () => {
  const comparison = compareScenarios(validStream)
  assert.equal(comparison.scenarios.length, 3)
  assert.equal(comparison.recordsAgree, true)
  assert.equal(comparison.decodedAgrees, true)
  assert.equal(comparison.errorAgrees, true)
  for (const scenario of comparison.scenarios) {
    assert.equal(scenario.result.records.length, 3)
    assert.equal(scenario.result.error, null)
  }

  // 含非法字节的流：三种切分的错误偏移一致，前序记录一致保留
  const bad = new Uint8Array(encoder.encode('{"type":"a"}\nxx').length + 2)
  const head = encoder.encode('{"type":"a"}\n')
  bad.set(head, 0)
  bad.set([0xc3, 0x2e], head.length) // 两字节序列的第二个字节不是续字节
  const badCompare = compareScenarios(bad)
  assert.equal(badCompare.recordsAgree, true)
  assert.equal(badCompare.errorAgrees, true)
  const offsets = badCompare.scenarios.map((s) => s.result.utf8Error?.offset)
  assert.deepEqual([...new Set(offsets)], [head.length + 1])
  for (const scenario of badCompare.scenarios) {
    assert.equal(scenario.result.records.length, 1)
  }
})

test('轨迹保留原始字节、切片边界与缓冲变化，并可还原原始字节流', () => {
  const size = 5
  const result = parseByteStream(validStream, size)
  const reconstructed: number[] = []
  let nextBoundary = 0
  for (const row of result.trace) {
    if (row.bytes > 0) {
      assert.equal(row.offset, nextBoundary, '切片边界按切块大小排列')
      nextBoundary = row.offset + row.bytes
      for (const token of row.sliceHex.split(' ')) reconstructed.push(parseInt(token, 16))
    }
  }
  assert.deepEqual(new Uint8Array(reconstructed), validStream)

  // 每个输入字节都有事件，且偏移连续
  assert.equal(result.decodeEvents.length, validStream.length)
  result.decodeEvents.forEach((event, index) => assert.equal(event.offset, index))
  assert.deepEqual(
    new Uint8Array(result.decodeEvents.map((event) => event.byte)),
    validStream,
  )
})

test('修改输入后重跑：历史快照不被新结果覆盖，错误偏移仍锚定字节流', () => {
  const history = new SessionHistory()
  const first = parseByteStream(validStream, 4)
  history.record(fingerprint(validStream), validStream, 4, first)
  assert.equal(history.list().length, 1)

  const mutatedBytes = new Uint8Array(validStream)
  const cut = findFourByteCut(mutatedBytes)
  assert.ok(cut)
  mutatedBytes[cut.at] = 0x2d // 把四字节字符的第三个字节（应为续字节）改成 '-'
  const second = parseByteStream(mutatedBytes, 4)
  history.record(fingerprint(mutatedBytes), mutatedBytes, 4, second)

  assert.equal(history.list().length, 2)
  const [latest, previous] = history.list()

  // 旧快照保持修改前的合法结果，未被新结果覆盖
  assert.equal(previous.result.error, null)
  assert.equal(previous.result.records.length, 3)
  assert.notEqual(latest.inputFingerprint, previous.inputFingerprint)

  // 新结果在字节流上定位到首个错误偏移，且前序完整记录保留
  assert.ok(latest.result.utf8Error)
  assert.equal(latest.result.utf8Error.kind, 'invalid-continuation')
  assert.equal(latest.result.utf8Error.offset, cut.at)
  assert.ok(latest.result.records.length <= previous.result.records.length)

  // 篡改历史快照不影响后续解析与解码器新实例
  const frozen = previous.result
  frozen.records.length = 0
  const again = parseChunks(validInput, 4)
  assert.equal(again.records.length, 3)
})

test('解码器 fatal 语义：任何路径都不产出 U+FFFD，ASCII 与多字节混排正确', () => {
  const stream = encoder.encode('A€中🌡\nB')
  const decoder = new IncrementalUtf8Decoder()
  const parts: string[] = []
  for (let i = 0; i < stream.length; i += 3) {
    const { text, error } = decoder.decode(stream.slice(i, i + 3))
    assert.equal(error, null)
    parts.push(text)
  }
  const { error: tail } = decoder.finish()
  assert.equal(tail, null)
  assert.equal(parts.join(''), 'A€中🌡\nB')
})

test('finish 对已出错的解码器不再追加截断错误（错误以首个非法字节为准）', () => {
  const decoder = new IncrementalUtf8Decoder()
  const r = decoder.decode(new Uint8Array([0xe4, 0x00]))
  assert.ok(r.error)
  assert.equal(r.error.kind, 'invalid-continuation')
  assert.equal(decoder.finish().error, null)
})
