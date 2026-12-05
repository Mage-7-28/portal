import { useEffect, useRef } from 'react'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, highlightActiveLineGutter, highlightActiveLine, drawSelection } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from '@codemirror/commands'
import { search, searchKeymap, openSearchPanel } from '@codemirror/search'
import { bracketMatching, defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { oneDark } from '@codemirror/theme-one-dark'
import { createTextModel } from '../utils/remoteTextModel.js'
import { createRawTextState } from '../utils/remoteTextState.js'

const languageFor = async path => {
  if (/\.(json|jsonl)$/i.test(path)) return (await import('@codemirror/lang-json')).json()
  if (/\.(jsx?|tsx?|mjs|cjs)$/i.test(path)) return (await import('@codemirror/lang-javascript')).javascript({ jsx: /[jt]sx$/i.test(path), typescript: /tsx?$/i.test(path) })
  if (/\.css$/i.test(path)) return (await import('@codemirror/lang-css')).css()
  if (/\.html?$/i.test(path)) return (await import('@codemirror/lang-html')).html()
  if (/\.py$/i.test(path)) return (await import('@codemirror/lang-python')).python()
  return []
}

const RemoteCodeEditor = ({ document: remote, onChange, onSave, onReady, disabled }) => {
  const container = useRef(null)
  const viewRef = useRef(null)
  const callbacks = useRef({ onChange, onSave, onReady })
  callbacks.current = { onChange, onSave, onReady }
  useEffect(() => {
    let disposed = false
    let view
    const { field: rawModel, extension: rawHistory } = createRawTextState(remote.rawText)
    void languageFor(remote.path).catch(() => []).then(language => {
      if (disposed) return
      view = new EditorView({
        parent: container.current,
        state: EditorState.create({
          doc: createTextModel(remote.rawText).text,
          extensions: [
            rawModel, rawHistory, history(), lineNumbers(), highlightActiveLineGutter(), highlightActiveLine(), drawSelection(),
            search({ top: true }), bracketMatching(), syntaxHighlighting(defaultHighlightStyle), oneDark, language,
            EditorView.contentAttributes.of({ 'aria-label': `编辑 ${ remote.path }`, spellcheck: 'false' }),
            keymap.of([{ key: 'Mod-s', run: () => { void callbacks.current.onSave(); return true } }, indentWithTab, ...defaultKeymap, ...historyKeymap, ...searchKeymap ]),
            EditorView.updateListener.of(update => {
              if (update.docChanged) callbacks.current.onChange(update.state.field(rawModel).raw)
            })
          ]
        })
      })
      viewRef.current = view
      callbacks.current.onReady({
        search: () => openSearchPanel(view), undo: () => undo(view), redo: () => redo(view),
        formatJson: () => {
          const content = `${ JSON.stringify(JSON.parse(view.state.field(rawModel).raw), null, 2) }${ /[\r\n]$/.test(view.state.field(rawModel).raw) ? '\n' : '' }`
          view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: content }})
        }
      })
      view.focus()
    })
    return () => {
      disposed = true
      view?.destroy()
      viewRef.current = null
      callbacks.current.onReady(null)
    }
  }, [ remote.path, remote.rawText ])
  useEffect(() => {
    // prepared 状态禁止继续输入，避免确认保存后到实际断开之间产生新的未保存内容。
    if (container.current) container.current.inert = disabled
  }, [disabled])
  return <div ref={container} className="remote-code-editor" />
}

export default RemoteCodeEditor
