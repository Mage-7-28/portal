const LOG_HIGHLIGHT_COLORS = {
  FATAL: 'red',
  ERROR: 'red',
  EXCEPTION: 'red',
  TRACEBACK: 'red',
  WARN: 'yellow',
  WARNING: 'yellow',
  INFO: 'blue',
  NOTICE: 'blue',
  SUCCESS: 'green',
  DEBUG: 'white',
  TRACE: 'white'
}
const LOG_HIGHLIGHT_PATTERN = /\b(FATAL|ERROR|EXCEPTION|TRACEBACK|WARN(?:ING)?|INFO|NOTICE|SUCCESS|DEBUG|TRACE)\b/gi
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

/**
 * 在 xterm 解析后装饰默认样式的日志关键词，避免数据分包或控制序列影响匹配。
 * 普通输出统一背景并保留前景色；仅检查可见区域及关键词边界，不改写 PTY 数据或复制选区。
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
    for (const { marker, decoration } of decorations.values()) {
      // 先删除装饰，再释放会将行号置为 -1 的标记，避免破坏 xterm 的装饰排序。
      decoration.dispose()
      marker.dispose()
    }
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
      // 最长关键词为 9 个 ASCII 字符，两侧各读取至少 10 列以判断自动换行处的单词边界。
      const contextRows = Math.ceil(10 / terminal.cols)
      const firstRow = Math.max(0, buffer.viewportY - contextRows)
      const lastRow = Math.min(buffer.length, buffer.viewportY + terminal.rows + contextRows)
      const positions = []
      const cell = buffer.getNullCell()
      let text = ''
      for (let row = firstRow; row < lastRow; row += 1) {
        const line = buffer.getLine(row)
        const backgrounds = []
        for (let x = 0; x < terminal.cols; x += 1) {
          line.getCell(x, cell)
          const width = cell.getWidth()
          if (!width) continue
          const chars = cell.getChars() || ' '
          const position = { row, x, width, plain: cell.isAttributeDefault() }
          if (row >= buffer.viewportY && row < buffer.viewportY + terminal.rows && (!cell.isBgDefault() || cell.isInverse())) {
            const foregroundColor = cell.isInverse() ? getCellForegroundColor(cell, terminal) : undefined
            const previous = backgrounds.at(-1)
            if (previous && previous.x + previous.width === x && previous.foregroundColor === foregroundColor) previous.width += width
            else backgrounds.push({ x, width, foregroundColor })
          }
          text += chars
          // 一个单元格可能包含代理对或组合字符，字符串索引不能直接用作终端列号。
          for (let index = 0; index < chars.length; index += 1) positions.push(position)
        }
        for (const background of backgrounds) {
          highlight(row, background.x, background.width, background.foregroundColor, terminal.options.theme.background)
        }
        if (!buffer.getLine(row + 1)?.isWrapped) {
          text += '\n'
          positions.push(null)
        }
      }

      for (const match of text.matchAll(LOG_HIGHLIGHT_PATTERN)) {
        const cells = positions.slice(match.index, match.index + match[0].length)
        if (cells.some(position => !position?.plain)) continue
        const color = terminal.options.theme[LOG_HIGHLIGHT_COLORS[match[0].toUpperCase()]]
        let segment = null
        for (const position of cells) {
          if (position.row < buffer.viewportY || position.row >= buffer.viewportY + terminal.rows) continue
          if (segment?.row === position.row) segment.width = position.x + position.width - segment.x
          else {
            if (segment) highlight(segment.row, segment.x, segment.width, color)
            segment = { row: position.row, x: position.x, width: position.width }
          }
        }
        if (segment) highlight(segment.row, segment.x, segment.width, color)
      }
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
