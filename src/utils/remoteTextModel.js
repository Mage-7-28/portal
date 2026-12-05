/** 保留原始换行；CodeMirror 的位置始终使用单字符 LF 坐标。 */
export const createTextModel = raw => {
  const breaks = []
  let extra = 0
  const text = raw.replace(/\r\n|\r|\n/g, (separator, offset) => {
    breaks.push({ at: offset - extra, extra, separator })
    extra += separator.length - 1
    return '\n'
  })
  const crlf = breaks.filter(item => item.separator === '\r\n').length
  return { raw, text, breaks, separator: crlf > breaks.length / 2 ? '\r\n' : '\n' }
}

export const rawOffset = (model, position) => {
  let low = 0
  let high = model.breaks.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (model.breaks[middle].at < position) low = middle + 1
    else high = middle
  }
  const previous = model.breaks[low - 1]
  return position + (previous ? previous.extra + previous.separator.length - 1 : 0)
}
