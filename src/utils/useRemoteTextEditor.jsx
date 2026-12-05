import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Alert, Button, Modal, Space, Spin, Tag } from 'antd'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import sftpManager from './sftpUtils.js'
import { normalizeError } from './constants.js'
import { notification } from './notificationUtils.js'
import { registerDocumentGuard } from './documentGuards.js'

const statuses = { clean: '未修改', dirty: '未保存', saving: '保存中', saved: '保存成功', conflict: '冲突', unknown: '保存结果待确认', failed: '保存失败' }

const waitTask = async task => {
  let unlisten
  let timer
  let querying = false
  let settle
  let rejectTask
  const promise = new Promise((resolve, reject) => { settle = resolve; rejectTask = reject })
  let revision = task.revision
  const accept = row => {
    if (row.transferId !== task.transferId || row.generation !== task.generation || row.revision < revision) return
    revision = row.revision
    if ([ 'succeeded', 'partial', 'failed', 'cancelled' ].includes(row.status)) settle(row)
  }
  try {
    unlisten = await listen('save-complete', event => accept(event.payload))
    const query = async () => {
      if (querying) return
      querying = true
      try {
        const result = await invoke('get_transfer_statuses', { transferIds: [task.transferId]})
        const row = result.find(item => item.transferId === task.transferId)
        if (row) accept(row)
        else rejectTask(new Error('原生保存状态不可用，请检查远端后再保存'))
      } catch (error) { rejectTask(error) } finally { querying = false }
    }
    timer = window.setInterval(() => void query(), 500)
    void query()
    return await promise
  } finally {
    unlisten?.()
    if (timer) window.clearInterval(timer)
  }
}

/** 一窗一个文档；正文只驻留内存，异步保存绑定捕获的文档对象。 */
export default function useRemoteTextEditor() {
  const [CodeEditor] = useState(() => lazy(() => import('../components/RemoteCodeEditor.jsx')))
  const [ document, setDocument ] = useState(null)
  const [ status, setStatus ] = useState('clean')
  const [ message, setMessage ] = useState('')
  const [ opening, setOpening ] = useState(false)
  const [ frozen, setFrozen ] = useState(false)
  const [ controls, setControls ] = useState(null)
  const [ localText, setLocalText ] = useState('')
  const [ guardDialog, setGuardDialog ] = useState(false)
  const [ guardBusy, setGuardBusy ] = useState(false)
  const [ visible, setVisible ] = useState(true)
  const docRef = useRef(null)
  const content = useRef('')
  const baseline = useRef('')
  const statusRef = useRef('clean')
  const pending = useRef(null)
  const openingRef = useRef(false)
  const frozenRef = useRef(false)
  const guardResolve = useRef(null)
  const guardPromise = useRef(null)
  const actions = useRef(null)
  const setEditorStatus = value => { statusRef.current = value; setStatus(value) }
  const install = useCallback(remote => {
    const doc = { ...remote, editorKey: crypto.randomUUID() }
    docRef.current = doc
    content.current = remote.rawText
    setLocalText(remote.rawText)
    baseline.current = remote.rawText
    setControls(null)
    setDocument(doc)
    setMessage('')
    setEditorStatus(remote.outcomeUnknown ? 'unknown' : remote.conflict ? 'conflict' : 'clean')
  }, [])

  const save = async (overwrite = false) => {
    if (pending.current) return pending.current
    if (frozenRef.current || openingRef.current || !docRef.current) return false
    const captured = docRef.current
    const text = content.current
    if (statusRef.current === 'unknown') return false
    setEditorStatus('saving')
    setMessage('')
    const work = (async () => {
      let submitted = false
      try {
        const task = await invoke('save_remote_text', { versionToken: captured.versionToken, text, overwrite })
        submitted = true
        const result = await waitTask(task)
        if (docRef.current !== captured) return false
        const token = result.result?.versionToken
        const remote = token ? await invoke('get_remote_text_state', { versionToken: token }) : null
        if (docRef.current !== captured) return false
        if (remote) {
          const updated = { ...captured, ...remote, latestText: remote.rawText, rawText: captured.rawText }
          docRef.current = updated
          setDocument(updated)
        }
        if (result.result?.editorStatus === 'saved' && result.status === 'succeeded') {
          baseline.current = text
          setEditorStatus(content.current === text ? 'saved' : 'dirty')
          return content.current === text
        }
        const next = result.result?.editorStatus
        setEditorStatus(next === 'conflict' ? 'conflict' : next === 'unknown' || result.error?.code?.includes('OutcomeUnknown') ? 'unknown' : 'failed')
        setMessage(result.message || result.error?.message || '保存未完成，本地内容已保留')
        return false
      } catch (error) {
        if (docRef.current === captured) {
          setEditorStatus(submitted || !error?.code ? 'unknown' : 'failed')
          setMessage(normalizeError(error))
        }
        return false
      } finally { pending.current = null }
    })()
    pending.current = work
    return work
  }

  const reconcile = async () => {
    if (pending.current || !docRef.current) return false
    const captured = docRef.current
    try {
      const current = await invoke('get_remote_text_state', { versionToken: captured.versionToken })
      const remote = await invoke('reconcile_remote_text', { versionToken: current.versionToken })
      if (docRef.current !== captured) return false
      const updated = { ...captured, ...remote, latestText: remote.rawText, rawText: captured.rawText }
      docRef.current = updated
      setDocument(updated)
      setMessage('')
      if (!remote.conflict && content.current === remote.rawText) {
        baseline.current = remote.rawText
        setEditorStatus('saved')
        return true
      }
      setEditorStatus('conflict')
      return false
    } catch (error) { setMessage(normalizeError(error)); return false }
  }

  const resolveGuard = result => {
    if (result) { frozenRef.current = true; setFrozen(true) }
    guardResolve.current?.(result)
    guardResolve.current = null
    guardPromise.current = null
    setGuardDialog(false)
  }
  const prepare = async () => {
    if (frozenRef.current) return true
    if (guardPromise.current) return guardPromise.current
    if (openingRef.current) return false
    if (pending.current) await pending.current
    if (frozenRef.current) return true
    if (guardPromise.current) return guardPromise.current
    if (!docRef.current || (content.current === baseline.current && ![ 'unknown', 'conflict' ].includes(statusRef.current))) {
      frozenRef.current = true
      setFrozen(true)
      return true
    }
    setVisible(true)
    setGuardDialog(true)
    guardPromise.current = new Promise(resolve => { guardResolve.current = resolve })
    return guardPromise.current
  }
  actions.current = { prepare, save, reconcile }
  useEffect(() => registerDocumentGuard({
    prepare: () => actions.current.prepare(),
    release: () => { frozenRef.current = false; setFrozen(false) }
  }), [])

  const open = async target => {
    if (openingRef.current || frozenRef.current) return
    if (!(await prepare())) return
    frozenRef.current = false
    setFrozen(false)
    openingRef.current = true
    setOpening(true)
    try {
      const connection = sftpManager.getConnectionInfo(target.id)
      const remote = await invoke('open_remote_text', { id: target.id, remotePath: target.path, expectedGeneration: connection?.generation })
      install(remote)
      setVisible(true)
    } catch (error) {
      void notification.warning('只能只读预览或下载', normalizeError(error), { delivery: 'in-app' })
    } finally { openingRef.current = false; setOpening(false) }
  }
  const close = async () => {
    if (!(await prepare())) return
    docRef.current = null
    setDocument(null)
    frozenRef.current = false
    setFrozen(false)
  }
  const onChange = raw => {
    content.current = raw
    setLocalText(raw)
    if (![ 'saving', 'conflict', 'unknown' ].includes(statusRef.current)) setEditorStatus(raw === baseline.current ? 'clean' : 'dirty')
  }
  const busy = status === 'saving' || opening || frozen
  const loadingDescription = opening ? '正在读取远程原始文本…'
    : document && visible && !controls ? '正在初始化编辑器和语法高亮…' : ''
  const view = <>
    {loadingDescription && createPortal(
      <Spin
        fullscreen
        size="large"
        description={loadingDescription}
        style={{ zIndex: 2000, backgroundColor: 'rgba(0, 0, 0, 0.82)' }}
        styles={{ description: { color: '#fff', fontSize: 18, fontWeight: 600, textShadow: 'none' }}}
      />,
      window.document.body
    )}
    {document && <Modal
      open={visible}
      title={<Space wrap><span>编辑：{document.path}</span><Tag>{statuses[status]}</Tag></Space>}
      rootClassName="compact-modal remote-editor-modal"
      width="min(1100px, calc(100vw - 24px))"
      onCancel={() => void close()}
      maskClosable={false}
      footer={<Space wrap>
        <span>UTF-8{document.bom ? ' BOM' : ''} · {document.newline} · ≤5 MiB</span>
        <Button onClick={() => setVisible(false)}>收起</Button>
        <Button disabled={busy} onClick={() => controls?.search()}>查找 / 替换</Button>
        <Button disabled={busy} onClick={() => controls?.undo()}>撤销</Button>
        <Button disabled={busy} onClick={() => controls?.redo()}>重做</Button>
        {/\.json$/i.test(document.path) && <Button disabled={busy} onClick={() => {
          try { controls?.formatJson() } catch (error) { setMessage(normalizeError(error)) }
        }}>格式化 JSON</Button>}
        {status === 'unknown' && <Button disabled={busy} onClick={() => void reconcile()}>检查远端结果</Button>}
        {status === 'conflict' && <>
          <Button disabled={busy} onClick={() => void Modal.confirm({ title: '丢弃本地修改并重新加载最新版本？', onOk: async () => {
            const remote = await invoke('reload_remote_text', { versionToken: docRef.current.versionToken })
            install(remote)
          } })}>重新加载最新版本</Button>
          <Button danger disabled={busy} onClick={() => void Modal.confirm({ title: '明确覆盖当前比较的远端版本？', content: '提交前仍会重新检查摘要；远端再次变化时将再次提示冲突。', onOk: () => save(true) })}>覆盖此版本</Button>
        </>}
        <Button type="primary" loading={status === 'saving'} disabled={busy || [ 'conflict', 'unknown' ].includes(status)} onClick={() => void save()}>保存 ⌘/Ctrl S</Button>
      </Space>}
    >
      {message && <Alert type="warning" showIcon title={message} />}
      {status === 'unknown' && <Alert type="warning" title="保存结果待确认。先检查远端，禁止直接重试；本地内容仍保留。" />}
      {status === 'conflict' && <details className="remote-editor-conflict"><summary>比较原始 / 本地 / 最新远端</summary><div>
        <section><strong>原始</strong><pre>{document.original ?? baseline.current}</pre></section>
        <section><strong>本地</strong><pre>{localText}</pre></section>
        <section><strong>最新远端</strong><pre>{document.latestText}</pre></section>
      </div></details>}
      <Suspense fallback={null}><CodeEditor key={document.editorKey} document={document} onChange={onChange} onSave={() => { if (!busy) return save() }} onReady={setControls} disabled={busy} /></Suspense>
    </Modal>}
    {document && !visible && <Button className="remote-editor-reopen" onClick={() => setVisible(true)}>编辑文档 · {statuses[status]}</Button>}
    <Modal open={guardDialog} title="有未保存的远程编辑内容" closable={false} maskClosable={false} keyboard={false} footer={<Space>
      <Button disabled={guardBusy} onClick={() => resolveGuard(false)}>取消操作</Button>
      <Button danger disabled={guardBusy} onClick={() => resolveGuard(true)}>放弃本地内容</Button>
      <Button type="primary" loading={guardBusy} disabled={status === 'conflict'} onClick={async () => {
        setGuardBusy(true)
        const accepted = await (statusRef.current === 'unknown' ? reconcile() : save())
        setGuardBusy(false)
        resolveGuard(accepted)
      }}>{status === 'unknown' ? '检查远端结果' : '保存并继续'}</Button>
    </Space>}>
      <p>{document?.path}</p><p>继续前请选择保存、放弃或取消。保存失败、冲突或结果待确认时保留文档与连接。</p>
    </Modal>
  </>
  return { open, view, opening, prepare, release: () => { frozenRef.current = false; setFrozen(false) } }
}
