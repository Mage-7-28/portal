const OUTPUT_HIGHLIGHT_COLORS = {
  string: 'green',
  error: 'red',
  warning: 'yellow',
  info: 'blue',
  success: 'green',
  debug: 'white',
  keyword: 'magenta',
  literal: 'yellow',
  number: 'cyan'
}
const OUTPUT_HIGHLIGHT_PATTERN = new RegExp([
  /(?<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\\n])*`)/.source,
  /(?<error>\b(?:FATAL|CRITICAL|ALERT|ERRORS?|EXCEPTIONS?|TRACEBACK|PANIC|FAIL(?:ED|URE)?|DENIED|REFUSED|TIMEOUT|UNAUTHORIZED|FORBIDDEN)\b)/.source,
  /(?<warning>\b(?:WARN(?:ING)?|CAUTION|DEPRECATED|RETRY(?:ING)?|PENDING)\b)/.source,
  /(?<info>\b(?:INFO|NOTICE|START(?:ED|ING)?|STOP(?:PED|PING)?|LISTENING)\b)/.source,
  /(?<success>\b(?:SUCCESS(?:FUL)?|SUCCEEDED|PASS(?:ED)?|OK|READY|DONE|COMPLETE(?:D)?|CONNECTED)\b)/.source,
  /(?<debug>\b(?:DEBUG|TRACE|VERBOSE)\b)/.source,
  /(?<keyword>\b(?:const|let|var|function|class|interface|type|enum|extends|implements|new|public|private|protected|static|final|void|async|await|return|if|else|switch|case|default|for|while|do|break|continue|try|catch|finally|throw|throws|import|export|from|as|in|of|def|with|except|raise|yield|lambda|fn|mut|impl|struct|trait|use|mod|pub|match|then|fi|done|esac|local|select|where|insert|into|update|delete|create|alter|drop|table|join|left|right|inner|outer|on|group|by|order|having|limit|offset|values|set|and|or|not|is|distinct|union)\b)/.source,
  /(?<literal>\b(?:true|false|null|undefined|none|nil)\b)/.source,
  /(?<number>\b(?:0x[\da-f]+|0b[01]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)\b)/.source
].join('|'), 'gi')
// shortcut: 仅识别通用词法和常见系统提示符；需要完整语法或自定义多行 PS1 时再接入专门解析。
const SHELL_PROMPT_PATTERN = new RegExp([
  /^(?:\([^\n()]+\)[ \t]+)*/.source,
  '(?:',
  /\[[^\s\]@]+@[^\s\]]+(?:[ \t]+[^\n\]]*)?\][ \t]*[$#%>]/.source,
  '|',
  /[^\s@:$#%>]+@[^\s:$#%>]+(?::[^\n$#%>]*|[ \t]+[^\n$#%>]*)?[$#%>]/.source,
  '|',
  /[^\s:$#%>]+:[^\n$#%>]+[ \t]+[^\s$#%>]+[$#%>]/.source,
  '|',
  /PS[ \t]+[^\n>]+>|[a-z]:\\[^\n>]*>/.source,
  ')(?=[ \\t]|$)'
].join(''), 'gim')
const ANSI_COLOR_NAMES = [
  'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
  'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'
]

/** 取消反色时恢复原前景色，避免把原背景色当作文字颜色而失去对比度。 */
const getCellForegroundColor = (cell, terminal) => {
  const theme = terminal.options.theme
  if (cell.isFgDefault()) return theme.foreground
  if (cell.isFgRGB()) return `#${ cell.getFgColor().toString(16).padStart(6, '0') }`
  let index = cell.getFgColor()
  if (index < 8 && cell.isBold() && terminal.options.drawBoldTextInBrightColors) index += 8
  if (index < 16) return theme[ANSI_COLOR_NAMES[index]]
  if (theme.extendedAnsi?.[index - 16]) return theme.extendedAnsi[index - 16]
  if (index >= 232) {
    const channel = (8 + (index - 232) * 10).toString(16).padStart(2, '0')
    return `#${ channel.repeat(3) }`
  }
  const levels = [ 0, 95, 135, 175, 215, 255 ]
  const color = index - 16
  return `#${ [ Math.floor(color / 36), Math.floor(color / 6) % 6, color % 6 ].map(value => levels[value].toString(16).padStart(2, '0')).join('') }`
}

/** 默认色及灰白色（含轻微偏色）允许补色，保留远端已指定的彩色文字。 */
const hasNeutralForeground = (cell, terminal) => {
  if (cell.isFgDefault()) return true
  if (cell.isFgPalette()) {
    const index = cell.getFgColor()
    if ([ 0, 7, 8, 15 ].includes(index) || index >= 232) return true
  }
  const color = getCellForegroundColor(cell, terminal)
  if (color.toLowerCase() === terminal.options.theme.foreground.toLowerCase()) return true
  const channels = color.slice(1).match(/../g).map(value => parseInt(value, 16))
  return Math.max(...channels) - Math.min(...channels) <= 48
}

/**
 * 在 xterm 解析后补充日志、代码词法与提示符的前景色，避免数据分包或控制序列影响匹配。
 * 普通输出统一背景并保留远端彩色；仅检查可见区域及关键词边界，不改写 PTY 数据或复制选区。
 * 备用屏幕保留远端样式，避免影响全屏程序的布局和选中状态。
 *
 * @param {import('@xterm/xterm').Terminal} terminal - 当前终端实例。
 * @returns {{refresh: () => void, dispose: () => void}} 主题刷新与清理接口。
 */
export const createTerminalLogHighlighter = terminal => {
  let pending = false
  let disposed = false
  let decorations = new Map()
  const clearDecorations = () => {
    // xterm 延迟批量删除装饰；全部登记删除后才能释放标记，避免行号变为 -1 破坏后续查找。
    for (const { decoration } of decorations.values()) decoration.dispose()
    for (const { marker } of decorations.values()) marker.dispose()
    decorations.clear()
  }
  const refresh = () => {
    const buffer = terminal.buffer.active
    if (terminal.element) terminal.element.dataset.bufferType = buffer.type
    const next = new Map()
    const highlight = (row, x, width, color, backgroundColor) => {
      const key = `${ row }:${ x }:${ width }:${ color }:${ backgroundColor }`
      const previous = decorations.get(key)
      if (previous?.marker.line === row && !previous.decoration.isDisposed) {
        next.set(key, previous)
        decorations.delete(key)
        return
      }
      const marker = terminal.registerMarker(row - buffer.baseY - buffer.cursorY)
      if (!marker) return
      const decoration = terminal.registerDecoration({ marker, x, width, foregroundColor: color, backgroundColor, layer: 'bottom' })
      if (decoration) next.set(key, { marker, decoration })
      else marker.dispose()
    }

    if (buffer.type === 'normal') {
      // 两侧补读常见关键词的边界，提示符只从实际逻辑行首开始匹配。
      const contextRows = Math.ceil(16 / terminal.cols)
      const firstRow = Math.max(0, buffer.viewportY - contextRows)
      const lastRow = Math.min(buffer.length, buffer.viewportY + terminal.rows + contextRows)
      const positions = []
      const visibleCells = []
      const cell = buffer.getNullCell()
      let text = ''
      for (let row = firstRow; row < lastRow; row += 1) {
        const line = buffer.getLine(row)
        for (let x = 0; x < terminal.cols; x += 1) {
          line.getCell(x, cell)
          const width = cell.getWidth()
          if (!width) continue
          const chars = cell.getChars() || ' '
          const position = { row, x, width, hidden: Boolean(cell.isInvisible()), neutral: hasNeutralForeground(cell, terminal) }
          if (row >= buffer.viewportY && row < buffer.viewportY + terminal.rows) visibleCells.push(position)
          if (row >= buffer.viewportY && row < buffer.viewportY + terminal.rows && (!cell.isBgDefault() || cell.isInverse())) {
            position.backgroundColor = terminal.options.theme.background
            if (cell.isInverse()) position.foregroundColor = getCellForegroundColor(cell, terminal)
          }
          text += chars
          // 一个单元格可能包含代理对或组合字符，字符串索引不能直接用作终端列号。
          for (let index = 0; index < chars.length; index += 1) positions.push(position)
        }
        if (!buffer.getLine(row + 1)?.isWrapped) {
          text += '\n'
          positions.push(null)
        }
      }

      const colorMatch = (match, color, prompt = false) => {
        const cells = positions.slice(match.index, match.index + match[0].length)
        if (cells.some(position => !position || position.hidden || (!prompt && !position.neutral))) return
        for (const position of cells) position.foregroundColor = color
      }
      for (const match of text.matchAll(OUTPUT_HIGHLIGHT_PATTERN)) {
        const kind = Object.keys(match.groups).find(key => match.groups[key] !== undefined)
        colorMatch(match, terminal.options.theme[OUTPUT_HIGHLIGHT_COLORS[kind]])
      }
      for (const match of text.matchAll(SHELL_PROMPT_PATTERN)) {
        const start = positions[match.index]
        if (start?.x !== 0 || buffer.getLine(start.row).isWrapped) continue
        colorMatch(match, terminal.options.theme.brightCyan, true)
      }

      // 每个单元格只合成一次前景和背景，避免反色归一装饰覆盖关键词颜色。
      let segment = null
      for (const position of visibleCells) {
        const { row, x, width, foregroundColor, backgroundColor } = position
        if (segment?.row === row && segment.x + segment.width === x && segment.foregroundColor === foregroundColor && segment.backgroundColor === backgroundColor) {
          segment.width += width
          continue
        }
        if (segment) highlight(segment.row, segment.x, segment.width, segment.foregroundColor, segment.backgroundColor)
        segment = foregroundColor || backgroundColor ? { row, x, width, foregroundColor, backgroundColor } : null
      }
      if (segment) highlight(segment.row, segment.x, segment.width, segment.foregroundColor, segment.backgroundColor)
    }
    clearDecorations()
    decorations = next
  }
  const schedule = () => {
    if (pending || disposed) return
    pending = true
    // 在同一任务结束前合并刷新，确保装饰先于 xterm 的下一帧绘制，避免原背景闪现。
    globalThis.queueMicrotask(() => {
      pending = false
      if (!disposed) refresh()
    })
  }
  const reset = () => {
    clearDecorations()
    schedule()
  }
  const listeners = [
    terminal.onWriteParsed(schedule),
    terminal.onScroll(schedule),
    terminal.onResize(reset),
    terminal.buffer.onBufferChange(reset)
  ]
  refresh()

  return {
    refresh,
    dispose: () => {
      disposed = true
      listeners.forEach(listener => listener.dispose())
      clearDecorations()
    }
  }
}
