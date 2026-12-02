// 内嵌 Catppuccin 与 GitHub Primer 配色（MIT），授权见 THIRD-PARTY-NOTICES.md。
const palettes = {
  mocha: {
    label: 'Mocha · 深色',
    background: '#1e1e2e',
    foreground: '#cdd6f4',
    cursor: '#f5e0dc',
    selectionBackground: '#45475a',
    black: '#45475a',
    red: '#f38ba8',
    green: '#a6e3a1',
    yellow: '#f9e2af',
    blue: '#89b4fa',
    magenta: '#f5c2e7',
    cyan: '#94e2d5',
    white: '#a6adc8',
    brightBlack: '#585b70',
    brightWhite: '#bac2de'
  },
  macchiato: {
    label: 'Macchiato · 深色',
    background: '#24273a',
    foreground: '#cad3f5',
    cursor: '#f4dbd6',
    selectionBackground: '#494d64',
    black: '#494d64',
    red: '#ed8796',
    green: '#a6da95',
    yellow: '#eed49f',
    blue: '#8aadf4',
    magenta: '#f5bde6',
    cyan: '#8bd5ca',
    white: '#a5adcb',
    brightBlack: '#5b6078',
    brightWhite: '#b8c0e0'
  },
  frappe: {
    label: 'Frappé · 深色',
    background: '#303446',
    foreground: '#c6d0f5',
    cursor: '#f2d5cf',
    selectionBackground: '#51576d',
    black: '#51576d',
    red: '#e78284',
    green: '#a6d189',
    yellow: '#e5c890',
    blue: '#8caaee',
    magenta: '#f4b8e4',
    cyan: '#81c8be',
    white: '#a5adce',
    brightBlack: '#626880',
    brightWhite: '#b5bfe2'
  },
  // 对齐 IDEA 当前的 GitHub Dark Experimental 配色，仅使用 ANSI 前景色。
  'idea-dark': {
    label: 'IDEA · 深色',
    background: '#1e1e1e',
    foreground: '#c9d1d9',
    cursor: '#79c0ff',
    selectionBackground: '#245187',
    black: '#484f58',
    red: '#ff7b72',
    green: '#3fb950',
    yellow: '#d29922',
    blue: '#58a6ff',
    magenta: '#bc8cff',
    cyan: '#39c5cf',
    white: '#b1bac4',
    brightBlack: '#6e7681',
    brightRed: '#ffa198',
    brightGreen: '#56d364',
    brightYellow: '#e3b341',
    brightBlue: '#79c0ff',
    brightMagenta: '#d2a8ff',
    brightCyan: '#56d4dd',
    brightWhite: '#f0f6fc'
  },
  latte: {
    label: 'Latte · 浅色',
    background: '#eff1f5',
    foreground: '#4c4f69',
    cursor: '#dc8a78',
    selectionBackground: '#bcc0cc',
    black: '#5c5f77',
    red: '#d20f39',
    green: '#40a02b',
    yellow: '#df8e1d',
    blue: '#1e66f5',
    magenta: '#ea76cb',
    cyan: '#179299',
    white: '#6c6f85',
    brightBlack: '#6c6f85',
    brightWhite: '#5c5f77'
  }
}

export const TERMINAL_THEMES = Object.fromEntries(Object.entries(palettes).map(([ id, { label, ...palette }]) => {
  const colors = {
    cursorAccent: palette.background,
    brightRed: palette.red,
    brightGreen: palette.green,
    brightYellow: palette.yellow,
    brightBlue: palette.blue,
    brightMagenta: palette.magenta,
    brightCyan: palette.cyan,
    ...palette
  }
  return [ id, { label, colors, style: Object.fromEntries(Object.entries(colors).map(([ key, value ]) => [ `--terminal-${ key }`, value ])) }]
}))

/**
 * 校验保存的终端主题；旧配置或非法值使用默认的 Mocha。
 *
 * @param {unknown} value - Store 中保存的主题标识。
 * @returns {string} 内置主题的稳定标识。
 */
export const normalizeTerminalTheme = value => typeof value === 'string' && Object.hasOwn(TERMINAL_THEMES, value) ? value : 'mocha'
