import { Select } from 'antd'
import { StoreKeys, normalizeError } from '../utils/constants.js'
import { store, useStoreValue } from '../utils/storeUtils.js'
import { notification } from '../utils/notificationUtils.js'
import { normalizeTerminalTheme, TERMINAL_THEMES } from '../utils/terminalThemes.js'

const options = Object.entries(TERMINAL_THEMES).map(([ value, theme ]) => ({ value, label: theme.label }))

/** 工作区与独立终端共用的全局主题偏好，保存失败时由 Store 恢复原值。 */
const TerminalThemeSelect = () => {
  const theme = normalizeTerminalTheme(useStoreValue(StoreKeys.TERMINAL_THEME))
  return (
    <Select
      className="terminal-theme-select"
      aria-label="终端主题"
      title="终端主题（自动保存）"
      size="small"
      value={theme}
      options={options}
      popupMatchSelectWidth={false}
      onChange={value => {
        void store.set(StoreKeys.TERMINAL_THEME, value).catch(error => {
          void notification.error('保存终端主题失败', normalizeError(error), { delivery: 'in-app' })
        })
      }}
    />
  )
}

export default TerminalThemeSelect
