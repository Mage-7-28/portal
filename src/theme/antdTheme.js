/**
 * Ant Design 主题配置。
 *
 * 开发运行时和构建脚本都从这里读取令牌，确保动态组件样式与静态提取结果一致。
 */
import { theme } from 'antd'
import { GlobalFontFamily, THEME_BG_INPUT, THEME_BG_PRIMARY, THEME_BG_SECONDARY, THEME_BORDER_COLOR, THEME_DANGER, THEME_PRIMARY_COLOR_FALLBACK, THEME_SUCCESS, THEME_TEXT_LINK, THEME_TEXT_PRIMARY, THEME_TEXT_SECONDARY, THEME_WARNING } from '../utils/constants.js'

// AntD 主题配置集中维护，开发服务器和 Tauri 安装包共用同一套运行时样式。
export const AntdThemeConfig = {
  // 项目只使用一个 antd 版本，关闭哈希类名便于自定义 CSS 稳定覆盖组件样式。
  hashed: false,
  // 固定 CSS 变量作用域，保证静态提取的样式与客户端运行时的类名一致。
  cssVar: { key: 'portal' },
  token: {
    colorPrimary: THEME_PRIMARY_COLOR_FALLBACK,
    colorPrimaryHover: '#538af9',
    colorPrimaryActive: '#2f5eb9',
    colorPrimaryBg: '#233558',
    colorPrimaryBgHover: '#2a4371',
    colorPrimaryBorder: '#2e4d89',
    colorPrimaryBorderHover: '#3871e1',
    colorPrimaryText: THEME_TEXT_LINK,
    colorPrimaryTextHover: THEME_TEXT_LINK,
    colorPrimaryTextActive: THEME_TEXT_LINK,
    colorBgBase: THEME_BG_PRIMARY,
    colorBgLayout: THEME_BG_SECONDARY,
    colorBgContainer: THEME_BG_PRIMARY,
    colorBgContainerDisabled: THEME_BG_PRIMARY,
    colorBgElevated: THEME_BG_INPUT,
    colorBgSpotlight: '#33353b',
    colorBorder: THEME_BORDER_COLOR,
    colorBorderSecondary: '#26282c',
    colorBorderDisabled: '#33353b',
    colorText: THEME_TEXT_PRIMARY,
    colorTextSecondary: THEME_TEXT_SECONDARY,
    colorTextTertiary: '#73767c',
    colorTextQuaternary: '#4c4f56',
    colorTextDisabled: '#4c4f56',
    colorTextPlaceholder: '#73767c',
    colorLink: THEME_TEXT_LINK,
    colorLinkHover: THEME_TEXT_LINK,
    colorLinkActive: THEME_TEXT_LINK,
    colorInfo: THEME_TEXT_LINK,
    colorInfoText: THEME_TEXT_LINK,
    colorInfoBg: '#233558',
    colorInfoBorder: '#2e4d89',
    colorSuccess: THEME_SUCCESS,
    colorSuccessText: THEME_SUCCESS,
    colorSuccessBg: '#203b2a',
    colorSuccessBorder: '#29583c',
    colorWarning: THEME_WARNING,
    colorWarningText: THEME_WARNING,
    colorWarningBg: '#44321d',
    colorWarningBorder: '#694820',
    colorError: THEME_DANGER,
    colorErrorText: THEME_DANGER,
    colorErrorBg: '#56272b',
    colorErrorBorder: '#80383e',
    controlItemBgHover: '#ffffff10',
    controlItemBgActive: '#2a4371',
    controlItemBgActiveHover: '#2e4d89',
    borderRadius: 5,
    borderRadiusLG: 8,
    motionDurationFast: '0.15s',
    motionDurationMid: '0.18s',
    motionDurationSlow: '0.24s',
    controlOutline: '#3871e1',
    controlOutlineWidth: 2,
    fontFamily: GlobalFontFamily,
    fontSize: 14,
    fontSizeSM: 13,
    lineHeight: 1.4,
    controlHeight: 32,
    controlHeightSM: 28,
    padding: 12,
    paddingSM: 8,
    margin: 14,
    marginSM: 8,
    wireframe: false
  },
  // darkAlgorithm 会重算种子色；恢复 IDEA 原值，避免主按钮和状态色被二次调暗。
  algorithm: [ seed => ({
    ...theme.darkAlgorithm(seed),
    colorPrimary: seed.colorPrimary,
    colorLink: seed.colorLink,
    colorInfo: seed.colorInfo,
    colorSuccess: seed.colorSuccess,
    colorWarning: seed.colorWarning,
    colorError: seed.colorError
  }), theme.compactAlgorithm ],
  components: {
    Popover: {
      colorBgElevated: THEME_BG_INPUT
    },
    Dropdown: {
      colorPrimary: THEME_TEXT_PRIMARY
    },
    Card: {
      headerBg: THEME_BG_PRIMARY,
      actionsBg: THEME_BG_SECONDARY,
      paddingLG: 14,
      paddingSM: 10
    },
    Modal: {
      titleFontSize: 15,
      contentBg: THEME_BG_PRIMARY,
      headerBg: THEME_BG_PRIMARY
    },
    Button: {
      primaryShadow: 'none',
      dangerShadow: 'none',
      defaultShadow: 'none',
      defaultBg: 'transparent',
      defaultColor: THEME_TEXT_PRIMARY,
      defaultHoverColor: THEME_TEXT_PRIMARY,
      defaultActiveColor: THEME_TEXT_PRIMARY,
      defaultHoverBorderColor: '#5f6269',
      defaultActiveBorderColor: '#5f6269',
      defaultHoverBg: '#ffffff17',
      defaultActiveBg: '#ffffff29',
      colorError: '#c54e58',
      colorErrorHover: '#e4656e',
      colorErrorActive: '#a4414a'
    },
    Input: {
      activeBorderColor: THEME_PRIMARY_COLOR_FALLBACK,
      hoverBorderColor: '#5f6269',
      activeShadow: '0 0 0 1px #3871e1'
    },
    Select: {
      selectorBg: THEME_BG_SECONDARY,
      optionSelectedBg: '#2a4371',
      optionSelectedColor: THEME_TEXT_PRIMARY,
      optionActiveBg: '#ffffff10',
      activeBorderColor: THEME_PRIMARY_COLOR_FALLBACK,
      hoverBorderColor: '#5f6269',
      activeOutlineColor: '#3871e1'
    },
    Segmented: {
      trackBg: THEME_BG_SECONDARY,
      itemSelectedBg: '#2a4371',
      itemSelectedColor: THEME_TEXT_PRIMARY,
      itemHoverBg: '#33353b'
    },
    Table: {
      headerBg: THEME_BG_SECONDARY,
      headerColor: THEME_TEXT_PRIMARY,
      rowHoverBg: '#ffffff10',
      rowSelectedBg: '#2a4371',
      rowSelectedHoverBg: '#2e4d89',
      cellPaddingBlockSM: 6,
      cellPaddingInlineSM: 8
    },
    Splitter: {
      splitBarSize: 3,
      splitBarDraggableSize: 12,
      splitTriggerSize: 12
    },
    Statistic: {
      titleFontSize: 12,
      contentFontSize: 21
    },
    Progress: {
      defaultColor: THEME_PRIMARY_COLOR_FALLBACK,
      remainingColor: THEME_BORDER_COLOR
    }
  }
}
