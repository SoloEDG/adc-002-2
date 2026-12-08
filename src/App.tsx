import { useMemo, useRef, useState } from 'react'
import { AlertTriangle, Binary, Braces, Bug, Check, CircleAlert, FileCode2, FlaskConical, History, ListTree, Play, RotateCcw, Scissors, Terminal } from 'lucide-react'
import {
  compareScenarios,
  fingerprint,
  parseByteStream,
  parseChunks,
  sampleInput,
  SessionHistory,
} from './domain'

const tabs = [
  { id: 'grammar', label: '协议语法', icon: Braces },
  { id: 'chunks', label: '输入切片', icon: Scissors },
  { id: 'scenario', label: '切分对比', icon: Binary },
  { id: 'trace', label: '状态机轨迹', icon: ListTree },
  { id: 'recovery', label: '错误恢复', icon: Bug },
  { id: 'properties', label: '属性测试', icon: FlaskConical },
  { id: 'history', label: '历史会话', icon: History },
]

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.length
  }
  return out
}

/** 含非法续字节的字节流：第一条完整记录在前，0x80 游离续字节在后 */
function buildInvalidContinuationStream(): Uint8Array {
  const before = new TextEncoder().encode('{"type":"first","ok":true}\n{"type":"second","text":"a')
  const stray = new Uint8Array([0x80])
  const after = new TextEncoder().encode('b"}\n{"type":"third"}\n')
  return concat([before, stray, after])
}

/** 在第一个四字节字符内部截断（4 字节只留 3 字节），用于 EOF 截断报告 */
function buildTruncatedFourByteStream(): Uint8Array {
  const base = new TextEncoder().encode('{"type":"hello","text":"跨块 UTF-8 🌡️"}\n{"type":"metric","value":23.4}')
  for (let i = 0; i < base.length; i += 1) {
    if (base[i] >= 0xf0 && base[i] <= 0xf4) {
      return base.slice(0, i + 3)
    }
  }
  return base
}

export function App() {
  const [active, setActive] = useState('chunks')
  const [input, setInput] = useState(sampleInput)
  const [chunkSize, setChunkSize] = useState(5)
  const [tested, setTested] = useState(true)
  /** 非 null 时以原始字节流为准（用于注入无法用文本表示的非法/截断字节） */
  const [rawStream, setRawStream] = useState<Uint8Array | null>(null)
  const [, setHistoryTick] = useState(0)

  const historyRef = useRef<SessionHistory | null>(null)
  if (!historyRef.current) historyRef.current = new SessionHistory()
  const history = historyRef.current

  const stream = useMemo(
    () => rawStream ?? new TextEncoder().encode(input),
    [rawStream, input],
  )
  const byteLength = stream.length
  const result = useMemo(() => parseByteStream(stream, chunkSize), [stream, chunkSize])
  const comparison = useMemo(() => compareScenarios(stream), [stream])

  const properties = [1, 2, 3, 5, 8, 13].map((size) => {
    const propertyResult = parseByteStream(stream, size)
    return {
      size,
      output: propertyResult.error ?? JSON.stringify(propertyResult.records),
      result: propertyResult,
    }
  })
  const same = properties.every((property) => property.output === properties[0].output)
  const errorOffset = result.utf8Error?.offset ?? null

  function resetSample() {
    setInput(sampleInput)
    setRawStream(null)
    setTested(true)
  }

  function loadTruncated() {
    setInput('（原始字节样例：四字节字符 🌡 在 EOF 前被截断，残留 3 字节前缀）')
    setRawStream(buildTruncatedFourByteStream())
    setTested(false)
  }

  function loadInvalidBytes() {
    setInput('（原始字节样例：第二条记录中插入游离续字节 0x80，首条记录已完成）')
    setRawStream(buildInvalidContinuationStream())
    setTested(false)
  }

  function runParser() {
    history.record(fingerprint(stream), stream, chunkSize, result)
    setTested(true)
    setHistoryTick((tick) => tick + 1)
  }

  const historyEntries = history.list()
  const distinctInputs = new Set(historyEntries.map((entry) => entry.inputFingerprint)).size

  return <main className="console-shell">
    <header className="console-top"><div className="console-brand"><span className="brand-glyph"><Terminal size={18} /></span><div><b>Chunk Protocol Workbench</b><small>STREAM PARSER / SESSION 8F2A</small></div></div><div className="top-right"><span className="build-state"><i />local fixture</span><span className="top-sep" /> UTF-8 · JSONL <button className="icon-btn" aria-label="重置样例" onClick={resetSample}><RotateCcw size={15} /></button></div></header>
    <div className="console-layout">
      <aside className="console-sidebar"><div className="side-label">PARSER PIPELINE</div><nav>{tabs.map(({ id, label, icon: Icon }) => <button key={id} onClick={() => { setActive(id); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }} className={active === id ? 'side-item active' : 'side-item'}><Icon size={16} /><span>{label}</span>{id === 'properties' && same && <Check size={14} className="side-ok" />}{id === 'history' && history.size > 0 && <span className="side-count">{history.size}</span>}</button>)}</nav><div className="side-info"><span>PROTOCOL</span><b>NDJSON / v1</b><small>one UTF-8 JSON value per line</small><div className="side-divider"/><span>DECODER</span><b>incremental UTF-8 / fatal</b><small>pending bytes buffered · no U+FFFD</small><div className="side-divider"/><span>BOUNDS</span><b>chunk size 1–64 bytes</b><small>input ≤ 8 KB / trace retained</small></div></aside>
      <section className="console-main"><div className="console-title"><div><div className="kicker">WORKSPACE / {active.toUpperCase()}</div><h1>任意切块解析器</h1><p>改变字节边界，结果应与一次性输入保持一致；未完成字符暂存于解码器。</p></div><button className="run-button" onClick={runParser}><Play size={14} fill="currentColor"/>解析输入</button></div>
        <div className="editor-grid"><section id="chunks" className="console-panel input-panel"><div className="panel-bar"><span><FileCode2 size={15}/>{rawStream ? '原始字节流（含非文本字节）' : '输入字节流'}</span><span>{byteLength} bytes · {fingerprint(stream)}</span></div><textarea aria-label="输入协议数据" value={input} onChange={(event) => { setInput(event.target.value); setRawStream(null); setTested(false) }} spellCheck={false}/><div className="editor-controls"><label>每块字节数 <input type="range" min="1" max="16" value={chunkSize} onChange={(event) => setChunkSize(Number(event.target.value))}/><b>{chunkSize} B</b></label><span className="fixture-buttons"><button onClick={loadTruncated}>载入四字节截断</button><button onClick={loadInvalidBytes}>载入非法续字节</button></span></div><div className="byte-ruler">{Array.from({ length: Math.min(32, byteLength) }, (_, index) => {
          const classes = [index % chunkSize === 0 ? 'chunk-start' : '', errorOffset === index ? 'byte-error' : ''].filter(Boolean).join(' ')
          return <span key={index} className={classes} title={errorOffset === index ? `首个错误偏移 @byte ${index}` : `byte ${index}`}>{index.toString(16).padStart(2, '0')}</span>
        })}{byteLength > 32 && <span className="ruler-more">…+{byteLength - 32}</span>}</div></section>
          <section id="recovery" className="console-panel output-panel"><div className="panel-bar"><span><Braces size={15}/>解析结果</span><span className={result.error ? 'parse-badge error' : 'parse-badge'}>{result.error ? 'INCOMPLETE' : 'VALID'}</span></div><div className="result-count"><strong>{result.records.length.toString().padStart(2, '0')}</strong><span>complete records retained</span><b>{result.error ? <CircleAlert size={15}/> : <Check size={15}/>}</b></div><pre>{result.records.length ? JSON.stringify(result.records, null, 2) : <span className="placeholder">等待完整记录</span>}</pre>{result.utf8Error && <div className="parse-error"><AlertTriangle size={15}/><span>{result.utf8Error.message}{result.truncatedPrefix.length > 0 && <em> · 残留前缀: {result.truncatedPrefix.map((b) => b.toString(16).padStart(2, '0')).join(' ')}</em>}</span></div>}{result.error && !result.utf8Error && <div className="parse-error"><CircleAlert size={15}/><span>{result.error}</span></div>}</section></div>

        <section id="scenario" className="console-panel scenario-panel"><div className="panel-bar"><span><Binary size={15}/>三种切分对比</span><span>{comparison.recordsAgree && comparison.errorAgrees && comparison.decodedAgrees ? 'ALL SCENARIOS AGREE' : 'DIVERGENCE'}</span></div>
          <div className="scenario-grid">{comparison.scenarios.map((scenario) => <div key={scenario.id} className={`scenario-card ${scenario.result.error ? 'has-error' : ''}`}><div className="scenario-name">{scenario.label}</div><div className="scenario-meta"><span>切片边界</span><b>{scenario.boundaries.map((b) => `@${b}`).join(' ') || '@0'}</b></div><div className="scenario-meta"><span>保留记录</span><b>{scenario.result.records.length} 条</b></div><div className="scenario-meta"><span>已解码</span><b>{[...scenario.result.decoded].length} 字符 / {new TextEncoder().encode(scenario.result.decoded).length} B</b></div><div className="scenario-meta"><span>暂存前缀</span><b>{scenario.result.truncatedPrefix.length ? scenario.result.truncatedPrefix.map((b) => b.toString(16).padStart(2, '0')).join(' ') : '—'}</b></div>{scenario.result.utf8Error && <div className="scenario-error"><AlertTriangle size={13}/><span>{scenario.result.utf8Error.kind} @byte {scenario.result.utf8Error.offset}</span></div>}{scenario.result.error && !scenario.result.utf8Error && <div className="scenario-error soft"><CircleAlert size={13}/><span>{scenario.result.error}</span></div>}</div>)}</div>
          <div className="scenario-verdict"><span className={comparison.recordsAgree ? 'verdict-ok' : 'verdict-bad'}><Check size={13}/>前序记录一致：{comparison.recordsAgree ? 'PASS' : 'FAIL'}</span><span className={comparison.decodedAgrees ? 'verdict-ok' : 'verdict-bad'}><Check size={13}/>已解码文本一致：{comparison.decodedAgrees ? 'PASS' : 'FAIL'}</span><span className={comparison.errorAgrees ? 'verdict-ok' : 'verdict-bad'}><Check size={13}/>错误与偏移一致：{comparison.errorAgrees ? 'PASS' : 'FAIL'}</span></div>
        </section>

        <section id="trace" className="console-panel trace-panel"><div className="panel-bar"><span><ListTree size={15}/>状态机轨迹</span><span>DECODER → PENDING BUFFER → LINE BUFFER → JSON VALUE</span></div><div className="trace-head"><span>OFFSET</span><span>SLICE (原始字节)</span><span>PENDING BEFORE → AFTER</span><span>STATE</span><span>OUTPUT</span></div><div className="trace-body">{tested && result.trace.map((row, index) => <div className="trace-row" key={`${row.offset}-${index}`}><span>{row.offset.toString().padStart(4, '0')} · {row.bytes}B</span><span className="trace-hex">{row.sliceHex || '— (EOF)'}</span><span className="trace-pending">{row.pendingBefore || '∅'} → {row.pendingAfter || '∅'}</span><span className={row.state.includes('ERROR') || row.state.includes('TRUNCATED') ? 'state-warn' : 'state-ok'}>{row.state}</span><span>{row.output}</span></div>)}{!tested && <div className="trace-empty">点击“解析输入”记录本次运行轨迹</div>}</div>
          <div className="byte-events"><div className="byte-events-head"><Binary size={13}/> 字节级解码事件（每字节一条，保留原始字节/动作/暂存变化；仅展示前 80 条）</div><div className="byte-events-body">{tested ? result.decodeEvents.slice(0, 80).map((event) => <span key={event.offset} className={`byte-event event-${event.action}`} title={`byte ${event.offset} = 0x${event.byte.toString(16).padStart(2, '0')} · ${event.action}${event.emitted ? ` · emit ${event.emitted}` : ''}${event.pending ? ` · pending ${event.pending}` : ''}`}>{event.offset.toString(16).padStart(2, '0')}:{event.byte.toString(16).padStart(2, '0')}<i>{event.action === 'accept' ? 'A' : event.action === 'buffer' ? 'B' : event.action === 'flush' ? 'F' : 'X'}</i></span>) : <span className="placeholder">等待运行</span>}{tested && result.decodeEvents.length > 80 && <span className="ruler-more">…+{result.decodeEvents.length - 80} 条事件</span>}</div></div>
        </section>
        <div className="lower-grid"><section id="properties" className="console-panel property-panel"><div className="panel-bar"><span><FlaskConical size={15}/>切分不变性</span><span>{same ? 'ALL PARTITIONS AGREE' : 'DIVERGENCE'}</span></div><p>同一字节流按不同边界送入，最终记录序列逐项比较。</p><div className="property-list">{properties.map((property) => <div key={property.size}><span>{property.size} B chunks</span><i style={{ width: `${Math.min(100, property.result.trace.length * 7)}%` }}/><b className={property.result.error ? 'bad' : 'good'}>{property.result.utf8Error ? `${property.result.utf8Error.kind}@${property.result.utf8Error.offset}` : property.result.error ? 'TRUNCATED' : property.result.records.length + ' records'}</b></div>)}</div></section><section className="console-panel grammar-panel"><div className="panel-bar"><span><Braces size={15}/>帧约定</span><span>JSON LINES</span></div><div className="grammar-row"><code>record</code><span>UTF-8 bytes → newline → JSON value</span></div><div className="grammar-row"><code>pending</code><span>未完成字符字节暂存解码器，跨切片续接</span></div><div className="grammar-row"><code>error</code><span>非法续字节定位首个错误字节的绝对偏移</span></div><div className="grammar-row"><code>eof</code><span>残留前缀报告 truncated，不产出 U+FFFD</span></div><div className="grammar-note">属性结论只对当前有限样例与列出的切分大小成立。</div></section></div>

        <section id="history" className="console-panel history-panel"><div className="panel-bar"><span><History size={15}/>历史会话（不可变快照）</span><span>{history.size} runs · {distinctInputs} distinct input{distinctInputs === 1 ? '' : 's'} <button className="history-clear" onClick={() => { history.clear(); setHistoryTick((tick) => tick + 1) }}>清空</button></span></div>{historyEntries.length === 0 ? <div className="history-empty">尚未运行。每次点击“解析输入”都会冻结一份记录/轨迹快照，修改输入后重跑不会覆盖旧结果。</div> : <div className="history-list">{historyEntries.map((entry, index) => <div key={entry.id} className={`history-row ${index === 0 ? 'latest' : ''}`}><span className="history-id">#{entry.id.toString().padStart(2, '0')}</span><span className="history-fp" title="输入指纹（长度 + FNV-1a）">{entry.inputFingerprint}</span><span>{entry.byteLength} B / {entry.chunkSize} B 切块</span><span>{entry.result.records.length} records</span><span className={entry.result.utf8Error ? 'history-bad' : entry.result.error ? 'history-warn' : 'history-ok'}>{entry.result.utf8Error ? `${entry.result.utf8Error.kind} @byte ${entry.result.utf8Error.offset}` : entry.result.error ? 'TRUNCATED' : 'VALID'}</span><span className="history-time">{entry.at.slice(11, 19)}</span></div>)}</div>}</section>
        <footer className="console-footer"><span>{active === 'grammar' ? '协议语法视图' : active === 'recovery' ? '错误恢复视图' : active === 'history' ? '历史解析快照视图' : '解析器状态已本地计算'}</span><span>{same ? 'partition invariance: pass' : 'partition invariance: fail'} · {byteLength} bytes · error base: byte stream offset</span></footer>
      </section>
    </div>
  </main>
}
