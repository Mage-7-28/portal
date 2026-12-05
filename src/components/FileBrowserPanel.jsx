/**
 * 文件浏览器业务容器。
 * 负责连接配置、凭据生命周期、远程目录请求、预览资源和页面级错误恢复。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { confirm } from '@tauri-apps/plugin-dialog'
import { invoke } from '@tauri-apps/api/core'
import { Alert, Button, Modal, Progress, Spin } from 'antd'
import { store, useStoreValue } from '../utils/storeUtils.js'
import sftpManager from '../utils/sftpUtils.js'
import { formatFileSize, getErrorCode, getErrorDetails, getReadableConnectionError, isCredentialError, PubSubBusinessKeyEnum, SftpConnectionStatus, StoreKeys, normalizeError } from '../utils/constants.js'
import { joinLocalPath, resolveDownloadPath } from '../utils/downloadUtils.js'
import { formatJsonPreviewAsync, getPreviewDescriptor, highlightCode, MAX_PREVIEW_BYTES } from '../utils/previewUtils.js'
import FileBrowser from './FileBrowser.jsx'
import useRemoteTextEditor from '../utils/useRemoteTextEditor.jsx'
import { closeServerWorkspaceWindow } from '../utils/terminalWindow.js'
import ConnectionList from './ConnectionList.jsx'
import AddConnectionModal from './AddConnectionModal.jsx'
import PasswordPromptModal from './PasswordPromptModal.jsx'
import AppIcon from './AppIcon.jsx'
import { notification } from '../utils/notificationUtils.js'
import { decryptPassword, encryptPassword } from '../utils/credentialUtils.js'
import { PROGRESS_EVENT_END, createProgressIds } from '../utils/progressState.js'
import { createNativeBatchWorkflow, createOperationLock, runTransferBatch } from '../utils/transferWorkflow.js'

/**
 * @typedef {Object} ConnectionProfile
 * @property {string} id - 持久化连接配置的稳定标识。
 * @property {string} name - 列表中展示的连接名称。
 * @property {string} host - SSH 服务器主机名或 IP 地址。
 * @property {number} port - SSH 服务端口。
 * @property {string} username - 登录用户名。
 * @property {'password'} authMethod - 当前支持的认证方式。
 * @property {string|null} hostKeyFingerprint - 用户确认过的主机密钥指纹。
 * @property {string} createdAt - 配置创建时间。
 * @property {string} updatedAt - 配置最近更新时间。
 * @property {string|null} encryptedPassword - Rust 加密后的持久化密码。
 * @property {number} revision - 原生存储分配的乐观并发版本。
 */

/**
 * @typedef {Object} ConnectionCredentials
 * @property {string} password - 仅保存在当前进程内存中的会话密码。
 * @property {number} [revision] - 凭据对应的连接配置版本。
 */

/**
 * @typedef {Object} RemoteEntry
 * @property {string} name - 当前目录中展示的文件或目录名称。
 * @property {string} path - 服务器返回的完整远程路径。
 * @property {boolean} isDirectory - 是否为目录。
 * @property {string} [kind] - 远程条目类型，例如 file、directory 或 symlink。
 * @property {number} [size] - 文件或链接自身的字节数。
 * @property {number} [modifiedAt] - 服务器返回的修改时间戳。
 */

/**
 * @typedef {Object} OperationStatus
 * @property {string} id - 当前操作的通知去重标识。
 * @property {(message: string) => void} start - 发布操作开始状态。
 * @property {(progress: number, message: string, details?: Object) => void} update - 发布操作进度状态。
 * @property {() => void} dismiss - 关闭本次操作状态。
 */

/**
 * 将旧版本或外部存储中的连接配置迁移为当前统一结构。
 *
 * @param {unknown} profile - 外部存储中读取到的原始配置。
 * @param {number} index - 原始配置数组中的索引，用于生成旧配置 ID。
 * @returns {ConnectionProfile|null} 可用的当前配置；缺少必要字段时返回 null。
 */
const normalizeProfile = (profile, index) => {
  if (!profile || typeof profile !== 'object' || !profile.host || !profile.username) return null
  return {
    id: profile.id || `legacy-${ profile.host }-${ profile.port || 22 }-${ profile.username }-${ index }`,
    name: profile.name || `${ profile.username }@${ profile.host }`,
    host: profile.host,
    port: Number(profile.port) || 22,
    username: profile.username,
    // 旧版本可能保存过私钥或 SSH Agent 配置，统一迁移为账户密码认证。
    authMethod: 'password',
    hostKeyFingerprint: profile.hostKeyFingerprint || null,
    encryptedPassword: typeof profile.encryptedPassword === 'string' ? profile.encryptedPassword : null,
    createdAt: profile.createdAt || '1970-01-01T00:00:00.000Z',
    updatedAt: profile.updatedAt || profile.createdAt || '1970-01-01T00:00:00.000Z',
    revision: Number.isSafeInteger(profile.revision) && profile.revision >= 0 ? profile.revision : 0
  }
}

/**
 * 按最近更新时间排序连接配置，保证最近使用的项目优先展示。
 *
 * @param {ConnectionProfile[]} profiles - 待排序的连接配置。
 * @returns {ConnectionProfile[]} 新数组，原数组不会被修改。
 */
const sortProfiles = (profiles) => [...profiles].sort((a, b) => new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt))

/** 比较会影响远程会话身份的字段；名称和密码密文变更不改变已认证的服务器。 */
const sameProfileIdentity = (left, right) => Boolean(left && right)
  && [ 'id', 'host', 'port', 'username', 'authMethod', 'hostKeyFingerprint' ].every(key => left[key] === right[key])

/**
 * 规范化跨平台远程路径，同时保留 Windows 盘符根目录。
 *
 * @param {string|undefined|null} path - 用户输入或服务器返回的远程路径。
 * @returns {string} 使用 `/` 分隔符的远程路径。
 */
const normalizeRemotePath = (path) => {
  const normalized = String(path || '/').trim().replaceAll('\\', '/')
  const driveOnly = /^([A-Za-z]):$/.exec(normalized)
  if (driveOnly) return `${ driveOnly[1] }:/`
  return normalized || '/'
}

/**
 * 在远程路径上追加一个文件名或目录名。
 *
 * @param {string} base - 当前远程目录路径。
 * @param {string} name - 要追加的项目名称。
 * @returns {string} 规范化后的远程子路径。
 */
const joinRemotePath = (base, name) => {
  const normalizedBase = normalizeRemotePath(base)
  if (normalizedBase === '/') return `/${ name }`
  return `${ normalizedBase.replace(/\/+$/, '') }/${ name }`
}

/**
 * 计算当前远程路径的父级，根目录和 Windows 盘符根目录保持不变。
 *
 * @param {string} path - 当前远程目录路径。
 * @returns {string} 可安全进入的父目录路径。
 */
const parentRemotePath = (path) => {
  const normalized = normalizeRemotePath(path)
  if (normalized === '/') return '/'
  if (/^[A-Za-z]:\/?$/.test(normalized)) return normalized.slice(0, 2) + '/'
  const withoutTrailingSlash = normalized.replace(/\/+$/, '')
  const parent = withoutTrailingSlash.slice(0, withoutTrailingSlash.lastIndexOf('/'))
  if (/^[A-Za-z]:$/.test(parent)) return `${ parent }/`
  return parent || '/'
}

/**
 * 从远程用户主目录推导 Windows 盘符；POSIX 路径返回空列表。
 *
 * @param {string} path - 服务器返回的用户主目录。
 * @returns {string[]} Windows 盘符根路径数组，或空数组。
 */
const deriveRemoteDrives = (path) => {
  const match = /^([A-Za-z]):(?:[/\\]|$)/.exec(path || '')
  return match ? [`${ match[1] }:/`] : []
}

/**
 * 管理 SSH 连接、远程目录、传输、预览和会话密码生命周期。
 *
 * @param {Object} props - 文件浏览器容器属性。
 * @param {boolean} [props.showHiddenFiles=false] - 是否请求并统计以点开头的远程项目。
 * @param {'standalone'|'launcher'|'session'} [props.workspaceMode='standalone'] - 独立页面、连接首页或文件会话模式。
 * @param {ConnectionProfile|null} [props.initialConnection=null] - 文件会话首次连接使用的持久化配置。
 * @param {number} [props.connectRequestId=0] - 首页再次请求打开同一连接时递增的重连序号。
 * @param {(connection: ConnectionProfile) => void} [props.onOpenConnection] - 首页请求打开文件标签的回调。
 * @param {(connection: ConnectionProfile) => void|Promise<void>} [props.onOpenTerminal] - 文件页请求打开终端标签的回调。
 * @param {(connection: ConnectionProfile, attemptId: number) => void} [props.onSessionConnected] - 文件会话就绪回调及本次尝试标识。
 * @param {(state: {status: string, message: string, phase: string, attemptId: number}) => void} [props.onSessionStateChange] - 同步连接阶段及尝试标识，供工作窗口展示并过滤过期回调。
 * @param {(disconnectHandler: (() => Promise<void>)|null) => void} [props.onSessionDisconnectReady] - 注册文件会话的统一断开清理流程。
 * @param {(connectionId: string) => void} [props.onConnectionDeleted] - 首页删除连接配置后的回调。
 * @param {(connection: ConnectionProfile) => void} [props.onConnectionSaved] - 首页保存连接配置后的回调。
 * @returns {JSX.Element} 连接列表、密码弹窗或已连接的文件浏览器视图。
 */
function FileBrowserPanel({
  showHiddenFiles = false,
  workspaceMode = 'standalone',
  initialConnection = null,
  connectRequestId = 0,
  onOpenConnection,
  onOpenTerminal,
  onSessionConnected,
  onSessionStateChange,
  onSessionDisconnectReady,
  onConnectionDeleted,
  onConnectionSaved
}) {
  // 只把以点开头视为隐藏项目。这是各类 SSH/SFTP 服务端可稳定提供的共同语义。
  const includeHiddenFiles = showHiddenFiles === true
  const editor = useRemoteTextEditor()
  // 订阅连接配置的共享 Store，使连接首页和多个文件标签始终使用同一份最新密文。
  const storedConnections = useStoreValue(StoreKeys.SSH_CONNECTIONS)
  const storedConnectionsRevision = useStoreValue(StoreKeys.SSH_CONNECTIONS_REVISION)
  // 持久化连接配置及当前进程内的临时凭据缓存。
  const [ connections, setConnections ] = useState([])
  const [ credentials, setCredentials ] = useState(new Map())
  const [ editingConnection, setEditingConnection ] = useState(null)
  const [ editModalVisible, setEditModalVisible ] = useState(false)
  // 当前活动连接的展示配置和 SFTP 会话 ID。
  const [ currentConnection, setCurrentConnection ] = useState(null)
  const [ currentConnectionId, setCurrentConnectionId ] = useState(null)
  // 远程文件浏览位置、列表数据及目录加载状态。
  const [ currentPath, setCurrentPath ] = useState('/')
  // 路径栏允许编辑未提交的草稿；所有远程操作仍绑定当前已加载目录。
  const [ pathInput, setPathInput ] = useState('/')
  const [ files, setFiles ] = useState([])
  const [ loading, setLoading ] = useState(false)
  const [ error, setError ] = useState(null)
  // 远程用户主目录和可选 Windows 盘符，用于路径栏快捷定位。
  const [ homeDir, setHomeDir ] = useState('')
  const [ drives, setDrives ] = useState([])
  // 密码输入流程及连接按钮的异步状态。
  const [ passwordPrompt, setPasswordPrompt ] = useState(null)
  const [ passwordPromptError, setPasswordPromptError ] = useState('')
  const [ passwordLoading, setPasswordLoading ] = useState(false)
  const [ connectingId, setConnectingId ] = useState(null)
  const [ connectionFailure, setConnectionFailure ] = useState('')
  const [ sessionState, setSessionState ] = useState({
    status: workspaceMode === 'session' ? 'connecting' : 'idle',
    phase: 'credentials',
    attemptId: 0,
    message: '正在读取连接配置...'
  })
  // 文件预览内容、阶段、目标名称和读取进度。
  const [ preview, setPreview ] = useState(null)
  const [ previewLoading, setPreviewLoading ] = useState(false)
  const [ previewStage, setPreviewStage ] = useState('reading')
  const [ previewTargetName, setPreviewTargetName ] = useState('')
  const [ previewProgress, setPreviewProgress ] = useState(null)
  // 请求序号用于丢弃过期响应；预览 URL 用于在替换或卸载时释放 Blob 资源。
  const requestId = useRef(0)
  const directoryAbortRef = useRef(null)
  const directoryRequestPrefixRef = useRef(null)
  const currentPathRef = useRef(currentPath)
  const directoryIntentRef = useRef(null)
  const latestDirectoryRequestRef = useRef(null)
  const loadRemoteDirectoryRef = useRef(null)
  const batchDownloadLockRef = useRef(null)
  if (!batchDownloadLockRef.current) batchDownloadLockRef.current = createOperationLock()
  const previewRequestId = useRef(0)
  const previewUrlRef = useRef(null)
  const previewAbortRef = useRef(null)
  // 不触发渲染的连接标记，供断线监听和异步探测判断事件是否仍属于当前会话。
  const activeConnectionIdRef = useRef(null)
  const connectingIdRef = useRef(null)
  const connectionAttemptRef = useRef(0)
  const handledConnectRequestRef = useRef(0)
  // 连接配置的最新快照和初始化 Promise，避免异步保存使用旧闭包覆盖新数据。
  const connectionsRef = useRef([])
  const connectionsReadyRef = useRef(Promise.resolve())
  const connectionsLoadStartedRef = useRef(false)
  const connectionsRevisionRef = useRef(-1)
  // 会话组件卸载和重连期间使用引用判断异步结果是否仍可写回当前标签。
  const componentMountedRef = useRef(false)
  const ownedConnectionIdRef = useRef(null)
  const sessionDisconnectHandlerRef = useRef(null)
  const initialConnectionRef = useRef(initialConnection)
  const handleConnectRef = useRef(null)
  initialConnectionRef.current = initialConnection

  useEffect(() => {
    onSessionStateChange?.(sessionState)
  }, [ onSessionStateChange, sessionState ])

  /**
   * 发布当前连接尝试的结构化阶段，避免父窗口根据文案猜测初始化进度。
   *
   * @param {{status: string, message: string, phase?: string}} nextState - 当前连接阶段。
   * @returns {void}
   */
  const updateSessionState = nextState => setSessionState({
    ...nextState,
    phase: nextState.phase || 'connection',
    attemptId: connectionAttemptRef.current
  })

  /**
   * 创建带唯一标识的操作进度发布器，保证过期事件不能清理新任务。
   *
   * @param {'delete'|'rename'} operation - 当前远程变更操作类型。
   * @param {string} fileName - 进度区域展示的文件或目录名称。
   * @param {(() => Promise<void>)|undefined} onCancel - 停止本次操作及未启动项目。
   * @returns {OperationStatus} 发布开始、更新和关闭事件的操作状态对象。
   */
  const createOperationStatus = (operation, fileName, onCancel) => {
    const progressIds = createProgressIds(`file-operation-${ operation }`)
    /**
     * 向当前窗口发布操作进度的统一载荷。
     *
     * @param {number} progress - 0 到 100 的操作进度。
     * @param {string} message - 操作阶段的主提示文本。
     * @param {Object} [details={}] - 队列位置、阶段等附加字段。
     * @returns {void}
     */
    const publish = (progress, message, details = {}) => {
      PubSubBusinessKeyEnum.SEND_MASK({
        ...progressIds,
        operation,
        fileName,
        progress,
        message,
        onCancel,
        ...details
      })
    }
    return {
      id: progressIds.taskId,
      start: message => publish(0, message),
      update: (progress, message, details) => publish(progress, message, details),
      dismiss: () => PubSubBusinessKeyEnum.SEND_MASK({
        ...progressIds,
        event: PROGRESS_EVENT_END
      })
    }
  }

  /**
   * 释放上一张图片预览生成的 Object URL，避免反复预览造成内存增长。
   *
   * @returns {void}
   */
  const releasePreviewUrl = useCallback(() => {
    if (!previewUrlRef.current) return
    window.URL.revokeObjectURL(previewUrlRef.current)
    previewUrlRef.current = null
  }, [])

  /**
   * 关闭预览并递增请求序号，使尚未完成的旧请求无法回写页面。
   *
   * @returns {void}
   */
  const closePreview = useCallback(() => {
    previewRequestId.current += 1
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    releasePreviewUrl()
    setPreview(null)
    setPreviewTargetName('')
    setPreviewProgress(null)
    setPreviewLoading(false)
    setPreviewStage('reading')
  }, [releasePreviewUrl])

  /**
   * 清空当前标签的远程视图和请求状态。
   *
   * @returns {void}
   */
  const resetRemoteView = useCallback(() => {
    activeConnectionIdRef.current = null
    requestId.current += 1
    directoryAbortRef.current?.abort()
    directoryAbortRef.current = null
    currentPathRef.current = '/'
    directoryIntentRef.current = null
    latestDirectoryRequestRef.current = null
    setCurrentConnection(null)
    setCurrentConnectionId(null)
    setCurrentPath('/')
    setPathInput('/')
    setFiles([])
    setHomeDir('')
    setDrives([])
    setError(null)
    updateSessionState({ status: 'idle', message: '尚未连接服务器' })
    closePreview()
    setLoading(false)
  }, [closePreview])

  // 文件标签卸载时只释放自己持有的 SSH 会话；其他服务器标签继续保持连接。
  useEffect(() => {
    componentMountedRef.current = true
    return () => {
      componentMountedRef.current = false
      requestId.current += 1
      directoryAbortRef.current?.abort()
      directoryAbortRef.current = null
      directoryIntentRef.current = null
      latestDirectoryRequestRef.current = null
      previewRequestId.current += 1
      previewAbortRef.current?.abort()
      const connectionId = ownedConnectionIdRef.current
      ownedConnectionIdRef.current = null
      activeConnectionIdRef.current = null
      if (connectionId) void sftpManager.disconnect(connectionId).catch(() => undefined)
    }
  }, [])

  // 组件卸载时释放最后一次图片预览的 Object URL。
  useEffect(() => () => releasePreviewUrl(), [releasePreviewUrl])

  // 将当前会话 ID镜像到 ref，供不应重新订阅的异步回调读取最新值。
  useEffect(() => {
    activeConnectionIdRef.current = currentConnectionId
  }, [currentConnectionId])

  // 订阅 SFTP 管理器的意外断线事件，并仅处理当前活动会话。
  useEffect(() => sftpManager.subscribeConnectionLost(({ id, reason }) => {
    if (activeConnectionIdRef.current !== id) return
    resetRemoteView()
    const message = reason || '服务器无响应，请重新连接'
    setConnectionFailure(message)
    updateSessionState({ status: 'error', message })
    void notification.error(`连接已断开：${ message }`)
  }), [resetRemoteView])

  // SSH 保活可以避免空闲 NAT 过期；主动探测也能在用户停留目录页面时
  // 及时发现服务器关闭连接。
  useEffect(() => {
    if (!currentConnectionId) return undefined
    const connectionId = currentConnectionId
    const record = sftpManager.getConnectionInfo(connectionId)
    const connection = { record, generation: record?.generation }
    let disposed = false
    let probing = false
    /**
     * 对当前会话执行一次轻量探测；同一时间只允许一个探测在途。
     *
     * @returns {Promise<void>} 探测完成或断线清理完成后的 Promise。
     */
    const probe = async () => {
      if (disposed || probing || activeConnectionIdRef.current !== connectionId || !sftpManager.isCurrentConnection(connectionId, connection)) return
      probing = true
      try {
        await sftpManager.checkConnection(connectionId)
      } catch (probeError) {
        // 探测失败本身就说明当前会话不可用，不能只依赖连接管理器是否已经更新状态。
        if (!disposed && activeConnectionIdRef.current === connectionId && sftpManager.isCurrentConnection(connectionId, connection)) {
          resetRemoteView()
          const message = normalizeError(probeError)
          setConnectionFailure(message)
          updateSessionState({ status: 'error', message })
          void notification.error(`连接已断开：${ message }`)
        }
      } finally {
        probing = false
      }
    }
    const timer = window.setInterval(() => void probe(), 15_000)
    return () => {
      disposed = true
      window.clearInterval(timer)
    }
  }, [ currentConnectionId, resetRemoteView ])

  /**
   * 仅接纳不早于当前全局版本的原生快照，避免跨窗口事件和 IPC 乱序回退配置。
   *
   * @param {{profiles: ConnectionProfile[], revision: number}} snapshot - 同一原生事务读取的配置及版本。
   * @returns {ConnectionProfile[]} 已知最新的配置，绝不返回被拒绝的旧数组。
   */
  const applyConnectionSnapshot = useCallback(snapshot => {
    if (!Array.isArray(snapshot?.profiles) || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0) {
      throw new Error('连接配置快照格式无效')
    }
    if (snapshot.revision <= connectionsRevisionRef.current) return connectionsRef.current
    const sorted = sortProfiles(snapshot.profiles.map(normalizeProfile).filter(Boolean))
    connectionsRevisionRef.current = snapshot.revision
    connectionsRef.current = sorted
    if (componentMountedRef.current) setConnections(sorted)
    return sorted
  }, [])

  /**
   * 注册 Store 监听后由原生进程读取并迁移配置，避免多个窗口同时回写旧数组。
   *
   * @returns {Promise<ConnectionProfile[]>} 当前连接配置快照。
   */
  const loadConnections = useCallback(async () => {
    await store.init()
    return applyConnectionSnapshot(await invoke('list_connection_profiles'))
  }, [applyConnectionSnapshot])

  // Store 的键事件可能在事务保存完成前到达，只作为失效通知，不直接采纳裸数组。
  useEffect(() => {
    void loadConnections().catch(loadError => {
      if (componentMountedRef.current) void notification.error('同步连接配置失败', normalizeError(loadError), { delivery: 'in-app', details: getErrorDetails(loadError) })
    })
  }, [ loadConnections, storedConnections, storedConnectionsRevision ])

  // 身份改变或配置删除时清理旧会话，不能以新服务器标题继续操作旧服务器。
  useEffect(() => {
    if (!currentConnection || connectionsRevisionRef.current < 0) return
    const latest = connections.find(item => item.id === currentConnection.id)
    if (sameProfileIdentity(currentConnection, latest)) {
      if (currentConnection.revision !== latest.revision) setCurrentConnection(latest)
      return
    }
    const id = currentConnection.id
    ownedConnectionIdRef.current = null
    resetRemoteView()
    void sftpManager.disconnect(id).catch(() => undefined)
    setCredentials(previous => {
      const updated = new Map(previous)
      updated.delete(id)
      return updated
    })
    const message = latest ? '连接配置已更改，请重新连接' : '连接配置已删除'
    setConnectionFailure(message)
    updateSessionState({ status: 'error', phase: 'credentials', message })
    void notification.error(message)
  }, [ connections, currentConnection, resetRemoteView ])

  // 首次加载连接配置；失败时保留用户可见的连接状态和错误说明。
  useEffect(() => {
    if (connectionsLoadStartedRef.current) return
    connectionsLoadStartedRef.current = true
    connectionsReadyRef.current = loadConnections()
    void connectionsReadyRef.current.catch(loadError => {
      if (!componentMountedRef.current) return
      setConnectionFailure(`读取连接配置失败：${ normalizeError(loadError) }`)
      updateSessionState({ status: 'error', message: `读取连接配置失败：${ normalizeError(loadError) }` })
    })
  }, [loadConnections])

  /**
   * 执行单条配置的原生原子操作，并继续通过 Store 事件同步其他窗口。
   *
   * @param {string} command - 原生连接配置命令。
   * @param {Object} args - 命令参数。
   * @returns {Promise<ConnectionProfile[]>} 本次操作提交后的完整配置快照。
   */
  const mutateConnectionProfiles = async (command, args) => {
    if (command === 'delete_connection_profile') {
      await closeServerWorkspaceWindow(args.id)
    } else if (command === 'save_connection_profile') {
      const previous = connectionsRef.current.find(item => item.id === args.profile.id)
      if (previous && (!sameProfileIdentity(previous, args.profile)
        || previous.encryptedPassword !== args.profile.encryptedPassword)) await closeServerWorkspaceWindow(args.profile.id)
    }
    await connectionsReadyRef.current
    const snapshot = await invoke(command, args)
    applyConnectionSnapshot(snapshot)
    const profiles = await loadConnections()
    const id = args.id || args.profile?.id
    const committed = snapshot.profiles.find(item => item.id === id)
    const latest = profiles.find(item => item.id === id)
    // 保存后的通知和明文缓存也必须属于本次提交，不能把旧密码绑定到更新的版本。
    if (Boolean(committed) !== Boolean(latest) || committed?.revision !== latest?.revision) {
      throw new Error('连接配置已再次更改，请重新打开后重试')
    }
    return profiles
  }

  /**
   * 保存新建或编辑后的连接配置，并把密码以密文形式持久化。
   *
   * @param {ConnectionProfile} profile - 已通过表单校验的新连接配置。
   * @param {ConnectionCredentials} credentialsForProfile - 本次保存使用的明文密码，仅用于调用加密命令。
   * @returns {Promise<void>} 配置保存和内存凭据更新完成后的 Promise。
   * @throws {Error} 当配置持久化失败或编辑版本过期时抛出。
   */
  const handleAddConnection = async (profile, credentialsForProfile) => {
    const password = credentialsForProfile?.password
    if (typeof password !== 'string' || password.length === 0) {
      throw new Error('密码不能为空')
    }
    // 编辑时保留弹窗打开时的版本，不用后续 Store 事件替换用户正在编辑的快照。
    const expectedRevision = editingConnection?.id === profile.id ? editingConnection.revision : null
    const encryptedPassword = await encryptPassword(password)
    const profiles = await mutateConnectionProfiles('save_connection_profile', {
      profile: { ...profile, encryptedPassword },
      expectedRevision
    })
    const savedProfile = profiles.find(item => item.id === profile.id)
    if (!savedProfile) throw new Error('连接配置不存在')
    setCredentials(previous => new Map(previous).set(profile.id, { password, revision: savedProfile.revision }))
    onConnectionSaved?.(savedProfile)
  }

  /**
   * 打开连接编辑弹窗；编辑期间不改变当前已建立的远程会话。
   *
   * @param {ConnectionProfile} connection - 待编辑的连接配置。
   * @returns {void}
   */
  const handleEditConnection = connection => {
    setEditingConnection(connection)
    setEditModalVisible(true)
  }

  /**
   * 关闭编辑弹窗并清空临时编辑状态。
   *
   * @returns {void}
   */
  const closeEditModal = () => {
    setEditModalVisible(false)
    setEditingConnection(null)
  }

  /**
   * 经用户确认后删除连接配置、内存密码及相关远程会话。
   *
   * @param {string} connectionId - 要删除的连接配置 ID。
   * @returns {Promise<void>} 删除或取消确认流程完成后的 Promise。
   */
  const handleDeleteConnection = async (connectionId) => {
    const profile = connectionsRef.current.find(item => item.id === connectionId)
    if (!profile) {
      void notification.error('删除连接失败：连接配置已删除', '', { delivery: 'in-app' })
      return
    }
    try {
      if (!(await confirm('删除连接配置？当前会话中的密码也会被清除。', { title: '删除连接', kind: 'warning' }))) return
      // 配置和布局由原生端同一事务删除；失败时不提前断开当前会话。
      await mutateConnectionProfiles('delete_connection_profile', { id: connectionId, expectedRevision: profile.revision })
      if (activeConnectionIdRef.current === connectionId) await handleDisconnect({ skipConfirm: true })
      await sftpManager.removeConnection(connectionId).catch(() => undefined)
      setCredentials(previous => {
        const updated = new Map(previous)
        updated.delete(connectionId)
        return updated
      })
      onConnectionDeleted?.(connectionId)
      void notification.success('连接已删除', '', { delivery: 'in-app' })
    } catch (deleteError) {
      void notification.error('删除连接失败', normalizeError(deleteError), { delivery: 'in-app', details: getErrorDetails(deleteError) })
    }
  }

  /**
   * 对握手时捕获的配置版本执行字段更新，防止旧身份覆盖较新的配置。
   *
   * @param {ConnectionProfile} profile - 发生操作时捕获的连接配置。
   * @param {Partial<ConnectionProfile>} changes - 需要覆盖的配置字段。
   * @returns {Promise<ConnectionProfile>} 更新后的配置。
   * @throws {Error} 当配置已更改、删除或本地 Store 写入失败时抛出。
   */
  const updateProfile = async (profile, changes) => {
    const profiles = await mutateConnectionProfiles('patch_connection_profile', {
      id: profile.id,
      changes,
      expectedRevision: profile.revision
    })
    const updated = profiles.find(item => item.id === profile.id)
    if (!updated) throw new Error('连接配置不存在')
    return updated
  }

  /**
   * 在认证成功后加密并回写握手时对应版本的密码。
   *
   * @param {ConnectionProfile} profile - 本次握手所使用的配置及版本。
   * @param {string} password - 已通过 SSH 认证的明文密码，仅在本次调用期间使用。
   * @returns {Promise<ConnectionProfile>} 更新后的配置。
   * @throws {Error} 当加密、配置并发校验或 Store 写入失败时抛出。
   */
  const persistConnectionPassword = async (profile, password) => {
    if (typeof password !== 'string' || password.length === 0) {
      throw new Error('密码不能为空')
    }
    const encryptedPassword = await encryptPassword(password)
    return updateProfile(profile, { encryptedPassword })
  }

  /** 每个连接阶段重新核对权威身份，拒绝迟到的握手继续使用已删除或已替换的配置。 */
  const requireCurrentProfile = async profile => {
    const latest = (await loadConnections()).find(item => item.id === profile.id)
    if (!sameProfileIdentity(profile, latest)) throw new Error('连接配置已更改或删除，请重新连接')
    return latest
  }

  /**
   * 执行连接、主机指纹确认、首个目录加载和凭据内存缓存。
   *
   * 错误会转换为用户可读通知；认证失败时会重新打开密码输入框。
   *
   * @param {ConnectionProfile} connection - 要连接的持久化配置。
   * @param {ConnectionCredentials|string} credentialsForProfile - 本次会话的密码对象或兼容旧调用的密码字符串。
   * @returns {Promise<void>} 连接成功、失败清理或重试提示完成后的 Promise。
   */
  const connectWithPassword = async (connection, credentialsForProfile) => {
    if (connectingIdRef.current) return
    connectionAttemptRef.current += 1
    const attemptId = connectionAttemptRef.current
    connectingIdRef.current = connection.id
    // 提交凭据后立即关闭输入框并更新连接状态。
    setPasswordPrompt(null)
    setPasswordPromptError('')
    setConnectingId(connection.id)
    setPasswordLoading(true)
    setLoading(true)
    setConnectionFailure('')
    updateSessionState({ status: 'connecting', phase: 'ssh', message: '正在建立 SSH 连接...' })
    if (!componentMountedRef.current) return
    const credentialsValue = typeof credentialsForProfile === 'string'
      ? { password: credentialsForProfile }
      : { password: credentialsForProfile?.password || '' }
    let connectionId = null
    let connectionRecord = null
    let connectionSnapshot = null
    let handshakeProfile = connection
    let retryMessage = ''
    const disconnectAttempt = async generation => {
      const current = sftpManager.getConnectionInfo(connectionId)
      const expectedGeneration = connectionSnapshot?.generation ?? generation
      if (!connectionId || !connectionRecord || current !== connectionRecord
        || (expectedGeneration != null && current.generation !== expectedGeneration)) return
      await sftpManager.disconnect(connectionId).catch(() => undefined)
    }
    try {
      // 从密码输入或解密时捕获的快照建立握手，不将旧凭据套到后来更改的主机身份上。
      // 身份核对不提升凭据的并发版本；否则旧密码可能借新版本覆盖用户刚修改的密文。
      await requireCurrentProfile(handshakeProfile)
      if (!componentMountedRef.current) return
      connectionId = await sftpManager.createConnection({ ...handshakeProfile, ...credentialsValue })
      connectionRecord = sftpManager.getConnectionInfo(connectionId)
      ownedConnectionIdRef.current = connectionId
      if (!componentMountedRef.current) {
        await disconnectAttempt()
        return
      }
      let result = await sftpManager.connect(connectionId)
      if (!componentMountedRef.current) {
        await disconnectAttempt(result.connected ? result.generation : undefined)
        return
      }

      if (result.requiresHostKeyConfirmation) {
        updateSessionState({ status: 'waiting-user', phase: 'host-key', message: '请确认服务器身份指纹后继续' })
        const accepted = await confirm(
          `首次连接 ${ handshakeProfile.host } 需要确认服务器身份。\n\n服务器指纹：${ result.hostKey.fingerprint }\n算法：${ result.hostKey.algorithm }\n\n只有确认这是你的目标服务器时才信任。Portal 会保存该指纹，后续如果同一服务器指纹变化会阻止连接。`,
          { title: '确认 SSH 主机密钥', kind: 'warning', okLabel: '信任并继续', cancelLabel: '取消' }
        )
        if (!accepted) throw new Error('已取消主机密钥确认')
        if (!componentMountedRef.current) return
        updateSessionState({ status: 'connecting', phase: 'ssh', message: '正在建立 SSH 连接...' })
        await sftpManager.updateHostKey(connectionId, result.hostKey.fingerprint)
        handshakeProfile = await updateProfile(handshakeProfile, { hostKeyFingerprint: result.hostKey.fingerprint })
        result = await sftpManager.connect(connectionId)
        if (!componentMountedRef.current) {
          await disconnectAttempt(result.connected ? result.generation : undefined)
          return
        }
      }

      if (!result.connected) throw new Error('服务器连接失败')
      connectionSnapshot = { record: connectionRecord, generation: result.generation }
      if (!sftpManager.isCurrentConnection(connectionId, connectionSnapshot)) {
        throw new Error('连接已更改，请重新连接')
      }
      await requireCurrentProfile(handshakeProfile)
      // 身份仍一致时，密码落盘失败不撤销已认证会话；身份改变则必须停止旧握手。
      try {
        handshakeProfile = await persistConnectionPassword(handshakeProfile, credentialsValue.password)
        if (componentMountedRef.current) {
          setCredentials(previous => new Map(previous).set(connection.id, {
            ...credentialsValue,
            revision: handshakeProfile.revision
          }))
        }
      } catch (credentialError) {
        handshakeProfile = await requireCurrentProfile(handshakeProfile)
        if (componentMountedRef.current) {
          void notification.error('保存密码失败', normalizeError(credentialError), { delivery: 'in-app', details: getErrorDetails(credentialError) })
        }
      }

      updateSessionState({ status: 'connecting', phase: 'files', message: '正在准备远程文件目录...' })
      if (!sftpManager.isCurrentConnection(connectionId, connectionSnapshot)) throw new Error('连接已更改，请重新连接')
      const home = await sftpManager.getRemoteUserHome(connectionId)
      if (!componentMountedRef.current) {
        await disconnectAttempt()
        return
      }
      let profile = await requireCurrentProfile(handshakeProfile)
      if (!componentMountedRef.current) {
        await disconnectAttempt()
        return
      }
      if (!sftpManager.isCurrentConnection(connectionId, connectionSnapshot)) throw new Error('连接已更改，请重新连接')
      activeConnectionIdRef.current = connectionId
      setCurrentConnection(profile)
      setCurrentConnectionId(connectionId)
      setHomeDir(home || '/')
      setDrives(deriveRemoteDrives(home || '/'))
      currentPathRef.current = normalizeRemotePath(home || '/')
      setCurrentPath(currentPathRef.current)
      setPathInput(currentPathRef.current)
      let directoryPromise = loadRemoteDirectory(home || '/', connectionId)
      let directoryResult = await directoryPromise
      while (true) {
        if (!componentMountedRef.current) return
        if (activeConnectionIdRef.current !== connectionId || !sftpManager.isCurrentConnection(connectionId, connectionSnapshot)) {
          throw new Error('连接已断开或更改')
        }
        const latestRequest = latestDirectoryRequestRef.current
        if (!latestRequest || latestRequest.connectionId !== connectionId
          || latestRequest.connection.record !== connectionSnapshot.record
          || latestRequest.connection.generation !== connectionSnapshot.generation) {
          throw new Error('远程目录请求已取消')
        }
        if (latestRequest.promise !== directoryPromise) {
          directoryPromise = latestRequest.promise
          directoryResult = await directoryPromise
          continue
        }
        if (directoryResult.status === 'failed') throw directoryResult.error
        if (directoryResult.status !== 'success') throw new Error('远程目录请求已取消')
        profile = await requireCurrentProfile(profile)
        // 配置读取期间也可能发生新导航，必须等待最新目录的真实结果。
        if (latestDirectoryRequestRef.current !== latestRequest) continue
        if (!componentMountedRef.current) return
        if (activeConnectionIdRef.current !== connectionId || !sftpManager.isCurrentConnection(connectionId, connectionSnapshot)) {
          throw new Error('连接已断开或更改')
        }
        break
      }
      setConnectionFailure('')
      setCurrentConnection(profile)
      onSessionConnected?.({ ...profile, id: connectionId }, attemptId)
      updateSessionState({ status: 'connected', phase: 'files', message: '文件目录已就绪' })
      void notification.success('连接成功', '', { delivery: 'in-app' })
    } catch (error) {
      if (!componentMountedRef.current) {
        await disconnectAttempt()
        return
      }
      if (connectionId && sftpManager.getConnectionInfo(connectionId) === connectionRecord
        && (!connectionSnapshot || connectionRecord?.generation === connectionSnapshot.generation)) {
        await sftpManager.removeConnection(connectionId).catch(() => undefined)
      }
      ownedConnectionIdRef.current = null
      const readableError = getReadableConnectionError(error)
      const credentialFailed = isCredentialError(error)
      if (credentialFailed) {
        setCredentials(previous => {
          const updated = new Map(previous)
          updated.delete(connection.id)
          return updated
        })
      }
      retryMessage = credentialFailed ? readableError : ''
      resetRemoteView()
      setConnectionFailure(readableError)
      updateSessionState({ status: 'error', phase: 'ssh', message: readableError })
      void notification.error(readableError, '', { delivery: 'in-app', details: getErrorDetails(error) })
    } finally {
      if (componentMountedRef.current) {
        if (connectingIdRef.current === connection.id) {
          connectingIdRef.current = null
          setLoading(false)
          setPasswordLoading(false)
          setConnectingId(null)
        }
        if (retryMessage) {
          setPasswordPrompt(connection)
          setPasswordPromptError(retryMessage)
          updateSessionState({ status: 'password', phase: 'credentials', message: retryMessage })
        } else {
          setPasswordPrompt(null)
          setPasswordPromptError('')
        }
      }
    }
  }

  /**
   * 处理用户点击连接；没有缓存密码时先显示密码输入框。
   *
   * @param {ConnectionProfile} connection - 用户选择的连接配置。
   * @returns {Promise<void>} 密码弹窗显示或连接流程完成后的 Promise。
   */
  const handleConnect = async (connection) => {
    if (connectingId || connectingIdRef.current) return
    if (!(await editor.prepare())) return
    editor.release()
    updateSessionState({ status: 'connecting', phase: 'credentials', message: '正在读取连接配置...' })
    try {
      await connectionsReadyRef.current
      await loadConnections()
    } catch (loadError) {
      const message = `读取连接配置失败：${ normalizeError(loadError) }`
      setConnectionFailure(message)
      updateSessionState({ status: 'error', phase: 'credentials', message })
      void notification.error(message, '', { delivery: 'in-app', details: getErrorDetails(loadError) })
      return
    }
    const latestConnection = connectionsRef.current.find(item => item.id === connection.id)
    if (!latestConnection) {
      const message = '连接配置已删除，请重新选择连接'
      setConnectionFailure(message)
      updateSessionState({ status: 'error', phase: 'credentials', message })
      void notification.error(message, '', { delivery: 'in-app' })
      return
    }
    if (workspaceMode === 'launcher' && onOpenConnection) {
      onOpenConnection(latestConnection)
      return
    }
    if (
      activeConnectionIdRef.current === latestConnection.id
      && sftpManager.getConnectionStatus(latestConnection.id) === SftpConnectionStatus.CONNECTED
    ) {
      updateSessionState({ status: 'connected', phase: 'files', message: '文件目录已就绪' })
      return
    }
    let credentialsValue = credentials.get(latestConnection.id)
    if (credentialsValue?.revision !== latestConnection.revision) credentialsValue = null
    if (!credentialsValue?.password && latestConnection.encryptedPassword) {
      try {
        const password = await decryptPassword(latestConnection.encryptedPassword)
        credentialsValue = { password, revision: latestConnection.revision }
        setCredentials(previous => new Map(previous).set(latestConnection.id, credentialsValue))
      } catch (error) {
        console.warn(`解密连接 ${ latestConnection.name } 的保存密码失败`, error)
      }
    }
    credentialsValue ||= { password: '' }
    if (!credentialsValue.password) {
      setPasswordLoading(false)
      setPasswordPromptError('')
      setPasswordPrompt(latestConnection)
      updateSessionState({ status: 'password', phase: 'credentials', message: '请输入连接密码' })
      return
    }
    await connectWithPassword(latestConnection, credentialsValue)
  }
  handleConnectRef.current = handleConnect

  // 新文件标签创建或首页再次请求同一断线标签时启动连接；已连接标签只获得焦点。
  useEffect(() => {
    if (workspaceMode !== 'session' || !initialConnectionRef.current || connectRequestId <= 0) return undefined
    // 初始化断线时旧请求仍可能在清理；保留新序号，等旧尝试结束后再消费重连请求。
    if (handledConnectRequestRef.current === connectRequestId || connectingId || connectingIdRef.current) return undefined
    const timer = window.setTimeout(() => {
      const connection = initialConnectionRef.current
      if (!connection || !componentMountedRef.current) return
      handledConnectRequestRef.current = connectRequestId
      if (
        activeConnectionIdRef.current === connection.id
        && sftpManager.getConnectionStatus(connection.id) === SftpConnectionStatus.CONNECTED
      ) return
      void handleConnectRef.current?.(connection)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [ connectRequestId, connectingId, workspaceMode ])

  /**
   * 关闭密码输入框并清理当前认证错误状态。
   *
   * @returns {void}
   */
  const handlePasswordPromptCancel = () => {
    setPasswordPrompt(null)
    setPasswordPromptError('')
    setPasswordLoading(false)
    if (workspaceMode === 'session') {
      setConnectionFailure('尚未连接服务器')
      updateSessionState({ status: 'idle', phase: 'credentials', message: '已取消连接，可重新连接服务器' })
    }
  }

  /**
   * 提交密码输入框，并异步开始建立连接。
   *
   * @param {{password: string}} values - 密码表单提交值。
   * @returns {void}
   */
  const handlePasswordPromptSubmit = ({ password }) => {
    if (!passwordPrompt || connectingId || connectingIdRef.current) return
    const connection = passwordPrompt
    void connectWithPassword(
      connection,
      { password }
    )
  }

  /**
   * 主动断开当前连接，并清理终端、会话和远程视图状态。
   * 关闭路径会抑制重复的连接丢失提示。
   *
   * @param {{skipConfirm?: boolean}} [options={}] - 是否跳过断开确认弹窗。
   * @returns {Promise<void>} 终端、SSH 会话和远程视图清理完成后的 Promise。
   */
  const handleDisconnect = async ({ skipConfirm = false } = {}) => {
    if (currentConnectionId && !skipConfirm) {
      try {
        const accepted = await confirm(
          `确定断开与“${ currentConnection?.name || currentConnection?.host || '当前服务器' }”的连接吗？`,
          {
            title: '断开连接',
            kind: 'warning',
            okLabel: '断开',
            cancelLabel: '取消'
          }
        )
        if (!accepted) return
      } catch (confirmError) {
        void notification.error('确认断开连接失败', normalizeError(confirmError), { delivery: 'in-app', details: getErrorDetails(confirmError) })
        return
      }
    }
    if (!(await editor.prepare())) {
      if (skipConfirm) throw new Error('已取消断开，编辑内容已保留')
      return
    }
    const connectionId = currentConnectionId
    // 用户主动断开时忽略正在传输中的连接事件；只有意外断开才显示重连提示。
    activeConnectionIdRef.current = null
    try {
      if (connectionId) await sftpManager.disconnect(connectionId)
    } catch (error) {
      activeConnectionIdRef.current = connectionId
      editor.release()
      if (skipConfirm) throw error
      void notification.error('断开连接失败', normalizeError(error), { delivery: 'in-app', details: getErrorDetails(error) })
      return
    }
    ownedConnectionIdRef.current = null
    resetRemoteView()
    setConnectionFailure('')
    editor.release()
  }

  sessionDisconnectHandlerRef.current = async () => {
    if (currentConnectionId) {
      await handleDisconnect({ skipConfirm: true })
      return
    }
    if (!(await editor.prepare())) throw new Error('已取消断开，编辑内容已保留')
    const connectionId = ownedConnectionIdRef.current
    activeConnectionIdRef.current = null
    if (connectionId) await sftpManager.disconnect(connectionId)
    ownedConnectionIdRef.current = null
    resetRemoteView()
    setConnectionFailure('')
  }

  useEffect(() => {
    if (workspaceMode !== 'session' || !onSessionDisconnectReady) return undefined
    onSessionDisconnectReady(() => sessionDisconnectHandlerRef.current?.())
    return () => onSessionDisconnectReady(null)
  }, [ onSessionDisconnectReady, workspaceMode ])

  /**
   * 加载远程目录；新导航同时取消旧请求并拒绝过期结果回写。
   *
   * @param {string} path - 要加载的远程目录路径。
   * @param {string|null} [connectionId=currentConnectionId] - 使用的 SSH 连接 ID。
   * @param {{preservePathInput?: boolean, preserveEntriesOnError?: boolean}} [options={}] - 后台刷新时保留路径草稿及上次列表。
   * @returns {Promise<{status: 'success'|'failed'|'superseded', error?: unknown}>} 本次加载结果。
   */
  const loadRemoteDirectory = useCallback((path, connectionId = currentConnectionId, options = {}) => {
    if (!connectionId) {
      setError('尚未连接服务器')
      return Promise.resolve({ status: 'failed', error: new Error('尚未连接服务器') })
    }
    const record = sftpManager.getConnectionInfo(connectionId)
    const connection = { record, generation: record?.generation }
    const normalizedPath = normalizeRemotePath(path)
    const currentRequest = ++requestId.current
    if (!directoryRequestPrefixRef.current) {
      directoryRequestPrefixRef.current = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${ Date.now() }-${ Math.random().toString(16).slice(2) }`
    }
    directoryAbortRef.current?.abort()
    const controller = new window.AbortController()
    directoryAbortRef.current = controller
    directoryIntentRef.current = { connectionId, path: normalizedPath }
    const directoryRequest = { connectionId, connection, promise: null }
    latestDirectoryRequestRef.current = directoryRequest
    setLoading(true)
    setError(null)
    // 目录统计属于低优先级任务，切换和刷新目录时必须先让出同一条 SFTP 会话。
    sftpManager.cancelDirectorySizeRequests(connectionId, '正在切换目录')
    directoryRequest.promise = (async () => {
      const superseded = () => controller.signal.aborted
        || currentRequest !== requestId.current
        || !componentMountedRef.current
        || activeConnectionIdRef.current !== connectionId
        || !sftpManager.isCurrentConnection(connectionId, connection)
      try {
        const result = await sftpManager.listRemoteDirectory(connectionId, normalizedPath, {
          showHiddenFiles: includeHiddenFiles,
          signal: controller.signal,
          requestId: `directory-${ directoryRequestPrefixRef.current }-${ currentRequest }`
        })
        if (superseded()) return { status: 'superseded' }
        currentPathRef.current = normalizedPath
        setFiles(result)
        setCurrentPath(normalizedPath)
        if (!options.preservePathInput) setPathInput(normalizedPath)
        return { status: 'success' }
      } catch (requestError) {
        if (controller.signal.aborted || currentRequest !== requestId.current || !componentMountedRef.current) {
          return { status: 'superseded' }
        }
        directoryIntentRef.current = { connectionId, path: currentPathRef.current }
        if (!options.preserveEntriesOnError) setFiles([])
        const connectionStillActive = activeConnectionIdRef.current === connectionId
          && sftpManager.getConnectionInfo(connectionId) === record
          && record?.generation === connection.generation
        if (sftpManager.getConnectionStatus(connectionId) !== SftpConnectionStatus.CONNECTED) {
          if (connectionStillActive) {
            const message = normalizeError(requestError)
            resetRemoteView()
            setConnectionFailure(message)
            updateSessionState({ status: 'error', phase: 'files', message })
            void notification.error(`连接已断开：${ message }`)
          }
        } else if (!connectionStillActive) {
          // 连接丢失事件已经完成页面重置，忽略这次过期请求的错误。
          return { status: 'superseded' }
        } else {
          setError(normalizeError(requestError))
        }
        return { status: 'failed', error: requestError }
      } finally {
        if (currentRequest === requestId.current) {
          directoryAbortRef.current = null
          setLoading(false)
        }
      }
    })()
    return directoryRequest.promise
  }, [ currentConnectionId, includeHiddenFiles, resetRemoteView ])
  loadRemoteDirectoryRef.current = loadRemoteDirectory

  /** 捕获变更发起时的连接对象和代次，不让同 ID 的重连继承旧操作。 */
  const captureOperationTarget = (connectionId, path) => {
    const record = sftpManager.getConnectionInfo(connectionId)
    const connection = { record, generation: record?.generation }
    return { connectionId, path, connection }
  }

  const isCurrentOperationTarget = target => Boolean(target?.connectionId)
    && sftpManager.isCurrentConnection(target.connectionId, target.connection)

  /**
   * 变更完成后失效目标目录的缓存，仅在仍显示该目录且没有前往别处的导航时刷新。
   *
   * @param {{connectionId: string, path: string, connection: Object}} target - 开始操作时捕获的远程连接和目录。
   * @returns {Promise<{status: 'success'|'failed'|'superseded'|'not-needed', error?: unknown}>} 刷新结果，与远程变更结果分开结算。
   */
  const refreshDirectoryAfterMutation = async target => {
    const { connectionId, path } = target
    if (!isCurrentOperationTarget(target)) return { status: 'superseded' }
    if (typeof path !== 'string') return { status: 'not-needed' }
    const normalizedPath = normalizeRemotePath(path)
    sftpManager.invalidateDirectorySizeCache(connectionId, normalizedPath)
    const intent = directoryIntentRef.current
    if (
      activeConnectionIdRef.current !== connectionId
      || currentPathRef.current !== normalizedPath
      || (intent && (intent.connectionId !== connectionId || intent.path !== normalizedPath))
    ) return { status: 'superseded' }
    try {
      return await loadRemoteDirectoryRef.current?.(normalizedPath, connectionId, {
        preservePathInput: true,
        preserveEntriesOnError: true
      }) || { status: 'not-needed' }
    } catch (error) {
      return { status: 'failed', error }
    }
  }

  /** 远端变更已经确认后，刷新失败只能改变反馈级别，不能误报变更失败或完整成功。 */
  const notifyMutationSuccess = (message, refresh, id) => {
    const options = { delivery: 'in-app', id }
    if (refresh?.status === 'failed') {
      void notification.warning(`${ message }，但目录刷新失败，请重新刷新查看`, '', {
        ...options,
        duration: Infinity,
        details: getErrorDetails(refresh.error)
      })
    } else {
      void notification.success(message, '', options)
    }
  }

  // 记录已经应用到远程列表的隐藏文件偏好，避免首次渲染重复刷新目录。
  const appliedHiddenFilesPreferenceRef = useRef(includeHiddenFiles)
  // 偏好切换后重新加载当前目录，使列表和目录大小统计使用同一过滤规则。
  useEffect(() => {
    const preferenceChanged = appliedHiddenFilesPreferenceRef.current !== includeHiddenFiles
    appliedHiddenFilesPreferenceRef.current = includeHiddenFiles
    if (!preferenceChanged || !currentConnectionId) return

    // 如果导航尚未完成，保留用户最后选择的目标而不是退回旧目录。
    const intent = directoryIntentRef.current
    const path = intent?.connectionId === currentConnectionId ? intent.path : currentPathRef.current
    void loadRemoteDirectory(path, currentConnectionId)
  }, [ currentConnectionId, includeHiddenFiles, loadRemoteDirectory ])

  /**
   * 处理远程路径输入框的回车提交。
   *
   * @param {React.KeyboardEvent<HTMLInputElement>} event - 路径输入框键盘事件。
   * @returns {void}
   */
  const handlePathSubmit = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void loadRemoteDirectory(event.currentTarget.value.trim() || '/')
    }
  }

  /**
   * 处理目录进入或文件预览请求；超过大小限制的文件直接提示下载。
   *
   * @param {RemoteEntry} entry - 用户点击的远程文件或目录条目。
   * @returns {Promise<void>} 目录加载、文件读取或预览状态更新完成后的 Promise。
   */
  const handleItemClick = async (entry) => {
    if (!(await editor.prepare())) return
    editor.release()
    if (entry.isDirectory) {
      await loadRemoteDirectory(joinRemotePath(currentPath, entry.name))
      return
    }
    const descriptor = getPreviewDescriptor(entry.name)
    if (Number(entry.size) > MAX_PREVIEW_BYTES) {
      void notification.error(`文件超过 ${ formatFileSize(MAX_PREVIEW_BYTES) } 的预览限制，请下载后打开`)
      return
    }
    if (descriptor.kind === 'unsupported') {
      closePreview()
      setPreview({
        kind: 'unsupported',
        name: entry.name,
        content: '此文件类型不支持预览。若文件是 UTF-8 文本，可检查后编辑；其他格式请下载后打开。',
        editorTarget: { id: currentConnectionId, path: joinRemotePath(currentPath, entry.name) }
      })
      return
    }
    const currentPreviewRequest = ++previewRequestId.current
    previewAbortRef.current?.abort()
    const previewController = new window.AbortController()
    previewAbortRef.current = previewController
    const previewId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `preview-${ Date.now() }-${ Math.random().toString(16).slice(2) }`
    releasePreviewUrl()
    setPreview(null)
    setPreviewTargetName(entry.name)
    setPreviewProgress({ current: 0, total: Number(entry.size) || 0, percent: 0 })
    setPreviewStage('reading')
    setPreviewLoading(true)
    try {
      const bytes = await sftpManager.getRemoteFileContent(
        currentConnectionId,
        joinRemotePath(currentPath, entry.name),
        previewId,
        (progress, payload) => {
          if (currentPreviewRequest !== previewRequestId.current) return
          setPreviewProgress(previous => ({
            current: Number(payload.current) || previous?.current || 0,
            total: Number(payload.total) || previous?.total || 0,
            percent: Number(progress) || 0
          }))
        },
        previewController.signal
      )
      if (currentPreviewRequest !== previewRequestId.current) return

      if (descriptor.kind === 'image') {
        const objectUrl = window.URL.createObjectURL(new window.Blob([bytes], { type: descriptor.mime }))
        previewUrlRef.current = objectUrl
        setPreview({
          kind: 'image',
          name: entry.name,
          url: objectUrl,
          mime: descriptor.mime
        })
      } else {
        let readOnlyReason = ''
        try {
          const strictText = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
          if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(strictText)) readOnlyReason = '包含二进制控制字符'
          if (/\r(?!\n)/u.test(strictText)) readOnlyReason = '含当前不支持编辑的单独 CR 换行'
        } catch { readOnlyReason = '不是严格 UTF-8 文本' }
        const content = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
        setPreviewStage('processing')
        const previewOptions = { signal: previewController.signal }
        const jsonPreview = descriptor.language === 'json' ? await formatJsonPreviewAsync(content, previewOptions) : null
        const displayContent = jsonPreview?.content ?? content
        const highlighted = descriptor.kind === 'code'
          ? await highlightCode(displayContent, descriptor.language, previewOptions)
          : null
        if (currentPreviewRequest !== previewRequestId.current) return
        setPreview({
          kind: descriptor.kind,
          name: entry.name,
          content: displayContent,
          html: highlighted?.html,
          plainContent: highlighted?.content,
          highlighted: highlighted?.highlighted,
          language: descriptor.language,
          readOnlyReason,
          editorTarget: readOnlyReason ? null : { id: currentConnectionId, path: joinRemotePath(currentPath, entry.name) },
          formattedJson: jsonPreview?.formatted || false
        })
      }
    } catch (previewError) {
      if (!previewController.signal.aborted && currentPreviewRequest === previewRequestId.current) {
        void notification.error('预览失败', normalizeError(previewError), { delivery: 'in-app', details: getErrorDetails(previewError) })
      }
    } finally {
      if (currentPreviewRequest === previewRequestId.current) {
        previewAbortRef.current = null
        setPreviewLoading(false)
        setPreviewProgress(null)
        setPreviewStage('reading')
      }
    }
  }

  /**
   * 返回当前远程目录的父目录。
   *
   * @returns {void}
   */
  const handleGoBack = () => {
    if (currentPath === '/' || !currentConnectionId) return
    void loadRemoteDirectory(parentRemotePath(currentPath))
  }

  /**
   * 手动刷新当前目录，或在上传完成时仅刷新仍然显示的目标目录。
   *
   * @param {{connectionId?: string, path?: string}|Object} [target] - 上传目标；按钮事件视为手动刷新。
   * @returns {Promise<void>|undefined} 需要异步刷新时返回其 Promise。
   */
  // FileBrowser 的异步上传队列保留发起时的回调，因此刷新也必须保留当时的会话代次。
  const refreshRecord = sftpManager.getConnectionInfo(currentConnectionId)
  const refreshConnection = { record: refreshRecord, generation: refreshRecord?.generation }
  const handleRefresh = target => {
    if (typeof target?.connectionId === 'string' && typeof target?.path === 'string') {
      return refreshDirectoryAfterMutation({ ...target, connection: target.connection || refreshConnection })
    }
    const connectionId = activeConnectionIdRef.current
    const intent = directoryIntentRef.current
    const path = intent?.connectionId === connectionId ? intent.path : currentPathRef.current
    return loadRemoteDirectoryRef.current?.(path, connectionId)
  }

  /**
   * 在发起操作的远程目录创建子目录，并按最新视图状态决定是否刷新。
   *
   * @param {string} name - 已通过界面校验的新目录名称。
   * @param {Object} target - 打开弹窗时捕获的连接和目录。
   * @returns {Promise<void>} 目录创建和必要刷新完成后的 Promise。
   * @throws {Error} 当远程目录创建失败时抛出。
   */
  const handleCreateDirectory = async (name, target) => {
    if (!isCurrentOperationTarget(target)) return
    let created = false
    try {
      await sftpManager.createRemoteDirectory(target.connectionId, joinRemotePath(target.path, name))
      created = true
    } finally {
      const refresh = await refreshDirectoryAfterMutation(target)
      if (created && isCurrentOperationTarget(target)) notifyMutationSuccess('文件夹已创建', refresh)
    }
  }

  /**
   * 将选中项目下载为单个原生批次，并只重试用户确认覆盖的冲突项。
   *
   * @param {RemoteEntry[]} entries - 要下载的远程文件或目录条目。
   * @param {() => void} [onConfirmed] - 用户确认下载后调用的回调。
   * @returns {Promise<boolean>} 全部项目成功下载时返回 true，否则返回 false。
   */
  const handleDownloadItems = async (entries, onConfirmed) => {
    if (!Array.isArray(entries) || entries.length < 2) return false
    const release = batchDownloadLockRef.current.acquire()
    if (!release) return false
    const target = captureOperationTarget(currentConnectionId, currentPath)
    const isCurrent = () => isCurrentOperationTarget(target)
    let progressIds
    try {
      if (!isCurrent()) return false
      const downloadPath = await resolveDownloadPath()
      if (!downloadPath || !isCurrent()) return false
      const previewNames = entries.slice(0, 3).map(entry => entry.name).join('、')
      const omittedCount = entries.length - Math.min(entries.length, 3)
      const accepted = await confirm(
        `确定下载选中的 ${ entries.length } 个项目吗？\n\n${ previewNames }${ omittedCount > 0 ? ` 等 ${ omittedCount } 项` : '' }\n\n保存到：${ downloadPath }`,
        {
          title: '确认批量下载',
          kind: 'warning',
          okLabel: '下载全部',
          cancelLabel: '取消'
        }
      )
      if (!accepted || !isCurrent()) return false
      onConfirmed?.()
      progressIds = createProgressIds('download-batch')
      const jobs = entries.map(entry => ({
        entry,
        localPath: joinLocalPath(downloadPath, entry.name),
        remotePath: entry.path || joinRemotePath(target.path, entry.name),
        isDirectory: Boolean(entry.isDirectory)
      }))
      let workflow
      const publishProgress = (progress, payload = {}) => {
        const fileIndex = Number(payload.fileIndex)
        const fileTotal = Number(payload.fileTotal)
        PubSubBusinessKeyEnum.SEND_MASK({
          ...payload,
          ...progressIds,
          progress: Math.round(Number(progress) || 0),
          fileName: payload.fileName || `${ entries.length } 个项目`,
          operation: 'download',
          queueIndex: Number.isFinite(Number(payload.queueIndex)) ? Number(payload.queueIndex) : 0,
          queueTotal: entries.length,
          pendingCount: Number.isFinite(Number(payload.pendingCount)) ? Number(payload.pendingCount) : undefined,
          folderQueueIndex: Number.isFinite(fileIndex) ? fileIndex : undefined,
          folderQueueTotal: Number.isFinite(fileTotal) ? fileTotal : undefined,
          overallProgress: Number.isFinite(Number(payload.overallProgress)) ? Number(payload.overallProgress) : undefined,
          current: payload.current,
          total: payload.total,
          completedBytes: payload.completedBytes,
          totalBytes: payload.totalBytes,
          onCancel: workflow ? () => workflow.cancel() : undefined
        })
      }
      workflow = createNativeBatchWorkflow({
        isCurrent,
        cancelTransfer: id => sftpManager.cancelTransfer(id),
        onProgress: publishProgress,
        transfer: (batch, context, overwrite) => sftpManager.transferBatch(
          target.connectionId,
          batch.map(({ localPath, remotePath, isDirectory }) => ({ localPath, remotePath, isDirectory })),
          {
            direction: 'download',
            connection: target.connection,
            shouldStart: context.isCurrent,
            overwrite,
            onProgress: context.reportProgress,
            onTransferId: id => {
              context.registerTransferId(id)
              if (context.isCurrent()) publishProgress(0)
            }
          }
        ),
        confirmOverwrite: job => confirm(
          `本地${ job.isDirectory ? '文件夹' : '文件' }已存在：\n${ job.localPath }\n${ job.isDirectory ? '是否合并并覆盖其中的文件？' : '是否覆盖？' }`,
          {
            title: '确认覆盖',
            kind: 'warning',
            okLabel: job.isDirectory ? '合并并覆盖' : '覆盖',
            cancelLabel: '跳过'
          }
        )
      })
      publishProgress(0)
      const result = await workflow.run(jobs)
      if (!isCurrent()) return false
      const { succeeded, skipped, failed, notStarted, unknown, unlistedSkipped, directoryCount } = result
      const failedNames = failed.map(item => item.item?.localPath || item.job.entry.name).join('、')
      const skippedCount = skipped.length + unlistedSkipped
      const summary = `已下载 ${ succeeded.length } 个文件${ directoryCount ? `、${ directoryCount } 个目录` : '' }${ skippedCount ? `，跳过 ${ skippedCount } 个` : '' }${ failed.length ? `，${ failed.length } 个失败` : '' }${ notStarted.length ? `，${ notStarted.length } 个未开始` : '' }${ unknown.length ? `，${ unknown.length } 个结果待核对` : '' }${ failedNames ? `：${ failedNames }` : '' }`
      if (failed.length || notStarted.length || unknown.length || result.cancelled) {
        const details = [ ...failed, ...unknown ].slice(0, 20).map(outcome => `${ outcome.item?.localPath || outcome.job.localPath }：${ getErrorDetails(outcome.item?.error || outcome.error) || '结果待核对，请检查本地文件' }`)
        void notification.error(`${ result.cancelled ? '下载已取消：' : '' }${ summary }`, '', {
          delivery: 'in-app', id: progressIds.taskId, details
        })
      } else void notification.success(summary, '', { delivery: 'in-app', id: progressIds.taskId })
      return !result.cancelled && !failed.length && !notStarted.length && !unknown.length && !skippedCount
    } catch (error) {
      if (isCurrent()) void notification.error('下载失败', normalizeError(error), { delivery: 'in-app', details: getErrorDetails(error) })
      return false
    } finally {
      if (progressIds) PubSubBusinessKeyEnum.SEND_MASK({ ...progressIds, event: PROGRESS_EVENT_END })
      release()
    }
  }

  /**
   * 删除一个远程项目，并将递归删除进度发布到当前窗口标题。
   *
   * @param {RemoteEntry} entry - 要删除的远程文件或目录条目。
   * @param {OperationStatus} status - 发布删除进度的操作状态对象。
   * @param {{connectionId: string, path: string, connection: Object}} target - 发起删除时捕获的远程目录和会话。
   * @param {{queueIndex?: number, queueTotal?: number, showBatchPosition?: boolean, context?: Object}} [options={}] - 批量位置及取消控制。
   * @returns {Promise<Object>} 原生端已验证的删除结果。
   * @throws {Error} 当远程删除失败或连接不可用时抛出。
   */
  const deleteRemoteEntry = async (entry, status, target, options = {}) => {
    const {
      queueIndex = 0,
      queueTotal = 1,
      showBatchPosition = false
    } = options
    return sftpManager.deleteRemoteItem(
      target.connectionId,
      joinRemotePath(target.path, entry.name),
      entry.isDirectory,
      (progress, payload = {}) => {
        const itemTotal = Number(payload.itemTotal) || 0
        const itemIndex = Number(payload.itemIndex) || 0
        const phase = payload.phase || 'deleting'
        const currentItem = payload.fileName || entry.name
        let operationMessage = itemTotal > 0 ? '正在删除文件...' : '正在删除...'
        if (phase === 'scanning') operationMessage = '正在扫描文件夹...'
        if (phase === 'cleaning') operationMessage = '正在清理文件夹...'
        if (showBatchPosition && itemTotal > 0) {
          operationMessage += ` (${ Math.min(itemIndex + 1, itemTotal) }/${ itemTotal })`
        }
        status.update(
          Math.round(Number(progress) || 0),
          showBatchPosition
            ? `第 ${ queueIndex + 1 }/${ queueTotal } 项：${ operationMessage }`
            : operationMessage,
          {
            phase,
            scannedEntries: payload.scannedEntries,
            fileName: currentItem,
            queueIndex: showBatchPosition
              ? queueIndex
              : (itemTotal > 0 ? Math.min(itemIndex, itemTotal - 1) : 0),
            queueTotal: showBatchPosition ? queueTotal : (itemTotal > 0 ? itemTotal : 1),
            pendingCount: showBatchPosition
              ? Math.max(queueTotal - queueIndex - 1, 0)
              : (itemTotal > 0 ? Math.max(itemTotal - itemIndex - 1, 0) : 0)
          }
        )
      },
      target.connection,
      {
        shouldStart: options.context?.isCurrent,
        onTransferId: options.context?.registerTransferId
      }
    )
  }

  /**
   * 询问确认后删除单个远程项目，并刷新当前目录。
   *
   * @param {RemoteEntry} entry - 要删除的远程文件或目录条目。
   * @returns {Promise<void>} 删除、刷新和通知处理完成后的 Promise。
   */
  const handleDeleteItem = async (entry) => {
    const target = captureOperationTarget(currentConnectionId, currentPath)
    if (!isCurrentOperationTarget(target)) return
    const description = entry.isDirectory
      ? `确定删除文件夹“${ entry.name }”及其所有内容吗？此操作无法撤销。`
      : `确定删除“${ entry.name }”吗？`
    try {
      const accepted = await confirm(description, {
        title: '删除远程项目',
        kind: 'warning',
        okLabel: '删除',
        cancelLabel: '取消'
      })
      if (!accepted || !isCurrentOperationTarget(target)) return
    } catch (confirmError) {
      void notification.error(`确认删除失败：${ normalizeError(confirmError) }`, '', {
        delivery: 'in-app', details: getErrorDetails(confirmError)
      })
      return
    }

    let batch
    const status = createOperationStatus('delete', entry.name, () => batch?.cancel())
    let refreshStarted = false
    status.start(entry.isDirectory ? '正在删除文件夹及其内容...' : '正在删除文件...')
    try {
      batch = runTransferBatch([entry], (job, context) => deleteRemoteEntry(job, status, target, { context }), {
        concurrency: 1,
        isCurrent: () => isCurrentOperationTarget(target),
        cancelTransfer: id => sftpManager.cancelTransfer(id)
      })
      const outcomes = await batch.promise
      const result = outcomes.succeeded[0]?.value
      if (!result) throw outcomes.failed[0]?.error || outcomes.unknown[0]?.error
        || { code: 'TransferCancelled', message: '删除已取消' }
      if (isCurrentOperationTarget(target)) status.update(92, '正在刷新目录...', { phase: 'refreshing' })
      refreshStarted = true
      const refresh = await refreshDirectoryAfterMutation(target)
      if (!isCurrentOperationTarget(target)) {
        void notification.warning('原连接的删除已完成，当前连接已更改，请核对原目录', '', {
          delivery: 'in-app', id: status.id, duration: Infinity,
          details: `原目录：${ target.path }\n${ entry.name }：${ result.outcome === 'alreadyAbsent' ? '目标已不存在' : '已确认删除' }`
        })
        return
      }
      notifyMutationSuccess(result.outcome === 'alreadyAbsent' ? '目标已不存在' : '已删除', refresh, status.id)
    } catch (deleteError) {
      const removed = Number(deleteError.result?.removedEntries) || 0
      const unknown = deleteError.result?.outcome === 'unknown'
        || [ 'TransferOutcomeUnknown', 'TransferStateUnavailable', 'OutcomeUnknown' ].includes(getErrorCode(deleteError))
      const message = unknown ? `${ removed > 0 ? `已确认删除 ${ removed } 项，其余` : '删除' }结果待核对，请刷新确认后再操作`
        : removed > 0 ? `部分内容已删除（${ removed } 项），剩余内容未完成：${ normalizeError(deleteError) }`
          : `删除失败：${ normalizeError(deleteError) }`
      void notification.error(message, '', {
        delivery: 'in-app', id: status.id,
        details: `原目录：${ target.path }\n${ entry.name }\n${ getErrorDetails(deleteError) }`
      })
    } finally {
      try {
        if (!refreshStarted) await refreshDirectoryAfterMutation(target)
      } finally {
        status.dismiss()
      }
    }
  }

  /**
   * 询问确认后批量删除远程项目，并汇总成功与失败结果。
   *
   * @param {RemoteEntry[]} entries - 要删除的远程文件或目录条目。
   * @param {() => void} [onConfirmed] - 用户确认删除后调用的回调。
   * @returns {Promise<boolean>} 全部项目删除成功时返回 true，否则返回 false。
   */
  const handleDeleteItems = async (entries, onConfirmed) => {
    if (!Array.isArray(entries) || entries.length < 2) return false
    const target = captureOperationTarget(currentConnectionId, currentPath)
    if (!isCurrentOperationTarget(target)) return false
    const previewNames = entries.slice(0, 3).map(entry => entry.name).join('、')
    const omittedCount = entries.length - Math.min(entries.length, 3)
    const accepted = await confirm(
      `确定删除选中的 ${ entries.length } 个项目吗？\n\n${ previewNames }${ omittedCount > 0 ? ` 等 ${ omittedCount } 项` : '' }\n\n文件夹及其内容也会被删除，此操作无法撤销。`,
      {
        title: '批量删除远程项目',
        kind: 'warning',
        okLabel: '删除全部',
        cancelLabel: '取消'
      }
    )
    if (!accepted || !isCurrentOperationTarget(target)) return false
    onConfirmed?.()

    let batch
    const status = createOperationStatus('delete', `${ entries.length } 个项目`, () => batch?.cancel())
    status.start(`正在删除 ${ entries.length } 个项目...`)
    let refreshStarted = false
    try {
      const progresses = Array(entries.length).fill(0)
      const scanned = Array(entries.length).fill(0)
      const entryIndexes = new Map(entries.map((entry, index) => [ entry, index ]))
      let progressTotal = 0
      let finished = 0
      const setProgress = (index, value) => {
        progressTotal += value - progresses[index]
        progresses[index] = value
      }
      const publishBatchProgress = (fileName, phase) => {
        if (!isCurrentOperationTarget(target)) return
        const progress = progressTotal / entries.length
        status.update(Math.round(progress), `正在删除：${ finished }/${ entries.length } 项已结束`, {
          fileName,
          phase,
          scannedEntries: scanned.reduce((total, count) => total + count, 0),
          queueIndex: finished,
          queueTotal: entries.length,
          pendingCount: Math.max(entries.length - finished, 0)
        })
      }
      batch = runTransferBatch(entries, async (entry, context) => {
        const itemStatus = {
          update: (progress, _message, details = {}) => {
            if (Number.isFinite(details.scannedEntries)) scanned[context.index] = details.scannedEntries
            setProgress(context.index, Math.max(0, Math.min(100, Number(progress) || 0)))
            publishBatchProgress(details.fileName || entry.name, details.phase)
          }
        }
        return deleteRemoteEntry(entry, itemStatus, target, { context })
      }, {
        concurrency: 4,
        isCurrent: () => isCurrentOperationTarget(target),
        cancelTransfer: id => sftpManager.cancelTransfer(id),
        onOutcome: (_state, outcome) => {
          const index = entryIndexes.get(outcome.job)
          if (index !== undefined) setProgress(index, 100)
          finished += 1
          publishBatchProgress(outcome.job.name, 'deleting')
        }
      })
      const result = await batch.promise
      if (isCurrentOperationTarget(target)) status.update(92, '正在刷新目录...', {
        phase: 'refreshing',
        queueIndex: entries.length,
        queueTotal: entries.length,
        pendingCount: 0
      })
      refreshStarted = true
      const refresh = await refreshDirectoryAfterMutation(target)
      const deletedCount = result.succeeded.length
      const alreadyAbsentCount = result.succeeded.filter(outcome => outcome.value?.outcome === 'alreadyAbsent').length
      const deletedSummary = alreadyAbsentCount
        ? `已删除 ${ deletedCount - alreadyAbsentCount } 个项目，${ alreadyAbsentCount } 个目标已不存在`
        : `已删除 ${ deletedCount } 个项目`
      const connectionChanged = !isCurrentOperationTarget(target)
      if (deletedCount === entries.length) {
        if (connectionChanged) {
          void notification.warning(`原连接${ deletedSummary }，当前连接已更改，请核对原目录`, '', {
            delivery: 'in-app', id: status.id, duration: Infinity,
            details: `原目录：${ target.path }`
          })
          return false
        }
        notifyMutationSuccess(deletedSummary, refresh, status.id)
        return true
      }
      const failures = [ ...result.failed, ...result.unknown ]
      const details = failures.slice(0, 20).map(outcome => {
        const removed = Number(outcome.error?.result?.removedEntries) || 0
        return `${ outcome.job.name }${ removed ? `（已删除部分内容：${ removed } 项）` : '' }：${ normalizeError(outcome.error) }\n${ getErrorDetails(outcome.error) }`
      })
      details.unshift(`原目录：${ target.path }${ connectionChanged ? '（连接已更改，未刷新新会话）' : '' }`)
      if (failures.length > 20) details.push(`另有 ${ failures.length - 20 } 个项目未完成，请在目录中核对`)
      if (refresh.status === 'failed') details.push(`目录刷新失败：${ getErrorDetails(refresh.error) }`)
      void notification.error(`${ deletedSummary }，${ result.failed.length } 个失败，${ result.notStarted.length } 个未开始，${ result.unknown.length } 个结果待核对`, '', {
        delivery: 'in-app', id: status.id, details
      })
      return false
    } finally {
      try {
        if (!refreshStarted) await refreshDirectoryAfterMutation(target)
      } finally {
        status.dismiss()
      }
    }
  }

  /**
   * 重命名远程项目并刷新当前目录；目录大小缓存由管理器统一失效。
   *
   * @param {RemoteEntry} entry - 待重命名的远程文件或目录条目。
   * @param {string} name - 用户输入的新名称。
   * @param {Object} target - 打开弹窗时捕获的连接和目录。
   * @returns {Promise<void>} 重命名和目录刷新完成后的 Promise。
   * @throws {Error} 当名称无效或远程重命名失败时抛出。
   */
  const handleRenameItem = async (entry, name, target) => {
    const trimmedName = name.trim()
    if (!trimmedName || trimmedName === entry.name) return
    if (!isCurrentOperationTarget(target)) return
    const status = createOperationStatus('rename', `${ entry.name } -> ${ trimmedName }`)
    let refreshStarted = false
    status.start('正在重命名...')
    try {
      await sftpManager.renameRemoteItem(
        target.connectionId,
        joinRemotePath(target.path, entry.name),
        joinRemotePath(target.path, trimmedName)
      )
      if (!isCurrentOperationTarget(target)) return
      status.update(82, '正在刷新目录...')
      refreshStarted = true
      const refresh = await refreshDirectoryAfterMutation(target)
      if (isCurrentOperationTarget(target)) notifyMutationSuccess('已重命名', refresh, status.id)
    } catch (renameError) {
      // 保持弹窗打开，让用户修正名称或重新尝试。
      throw renameError
    } finally {
      try {
        if (!refreshStarted) await refreshDirectoryAfterMutation(target)
      } finally {
        status.dismiss()
      }
    }
  }

  /**
   * 按预览描述符渲染图片、文本、代码或加载状态。
   *
   * @returns {JSX.Element|null} 当前预览内容；没有预览时返回 null。
   */
  const renderPreviewContent = () => {
    if (previewLoading) {
      const current = previewProgress?.current || 0
      const total = previewProgress?.total || 0
      const percent = previewProgress?.percent || 0
      return (
        <div className="preview-loading">
          <span>{previewStage === 'processing' ? '正在整理预览...' : '正在读取文件...'}</span>
          <Progress
            className="preview-progress"
            percent={total > 0 ? percent : 0}
            status="active"
            showInfo={false}
          />
          <div className="preview-progress-meta">
            <span>{total > 0 ? `${ formatFileSize(current) } / ${ formatFileSize(total) }` : '正在建立传输通道'}</span>
            {total > 0 && <span>{percent}%</span>}
          </div>
        </div>
      )
    }
    if (!preview) return null
    if (preview.kind === 'image') {
      return (
        <div className="image-preview-shell">
          <img className="image-preview" src={preview.url} alt={preview.name} />
        </div>
      )
    }
    if (preview.kind === 'code') {
      return (
        <>
          {!preview.highlighted && (
            <div className="preview-note">
              {preview.formattedJson ? 'JSON 已格式化显示；文件较大，已关闭语法高亮以保持流畅。' : '文件较大或语法规则不可用，已关闭语法高亮。'}
            </div>
          )}
          {/* 大文件未高亮时直接渲染文本，避免额外构造 HTML。 */}
          {preview.highlighted ? (
            <pre
              className="file-preview code-preview"
              dangerouslySetInnerHTML={{ __html: preview.html || '' }}
            />
          ) : (
            <pre className="file-preview code-preview">{preview.plainContent ?? preview.content}</pre>
          )}
        </>
      )
    }
    return <pre className="file-preview">{preview.content}</pre>
  }

  if (currentConnectionId && currentConnection) {
    return (
      <>
        {editor.view}
        <FileBrowser
          currentPath={currentPath}
          pathInput={pathInput}
          files={files}
          loading={loading}
          error={error}
          currentConnection={currentConnection}
          currentConnectionId={currentConnectionId}
          showHiddenFiles={includeHiddenFiles}
          homeDir={homeDir}
          drives={drives}
          handleGoBack={handleGoBack}
          handlePathChange={event => setPathInput(event.target.value)}
          handlePathCancel={() => setPathInput(currentPath)}
          handlePathSubmit={handlePathSubmit}
          handleRefresh={handleRefresh}
          handleItemClick={handleItemClick}
          handleCreateDirectory={handleCreateDirectory}
          handleDeleteItem={handleDeleteItem}
          handleDeleteItems={handleDeleteItems}
          handleDownloadItems={handleDownloadItems}
          handleRenameItem={handleRenameItem}
          handleDriveSelect={path => void loadRemoteDirectory(path)}
          handleDisconnect={handleDisconnect}
          showConnectionSummary={workspaceMode !== 'session'}
          showDisconnectAction={workspaceMode !== 'session'}
          showTerminalAction={workspaceMode !== 'session'}
          onOpenTerminal={onOpenTerminal}
        />
        <Modal
          rootClassName="compact-modal preview-modal"
          title={`预览：${ preview?.name || previewTargetName || '' }`}
          open={Boolean(preview) || previewLoading}
          onCancel={closePreview}
          footer={preview?.editorTarget ? <Button type="primary" loading={editor.opening} onClick={async () => {
            const target = preview.editorTarget
            closePreview()
            await editor.open(target)
          }}>{preview.kind === 'unsupported' ? '检查并编辑 UTF-8 文本' : '编辑原始文本'}</Button> : null}
          width="min(900px, calc(100vw - 32px))"
          destroyOnHidden
        >
          {preview?.readOnlyReason && <Alert type="info" title={`只读：${ preview.readOnlyReason }，请下载后使用本地应用打开。`} />}
          {renderPreviewContent()}
        </Modal>
        <PasswordPromptModal
          visible={Boolean(passwordPrompt)}
          connection={passwordPrompt}
          loading={passwordLoading}
          errorMessage={passwordPromptError}
          onCancel={handlePasswordPromptCancel}
          onSubmit={handlePasswordPromptSubmit}
        />
      </>
    )
  }

  if (workspaceMode === 'session') {
    const connection = initialConnectionRef.current
    const isConnecting = Boolean(connectingId)
    return (
      <>
        {editor.view}
        <div className="session-connection-state" role="status" aria-live="polite">
          <AppIcon name="server" />
          {isConnecting ? (
            <div className="session-connection-progress">
              <Spin size="small" />
              <span>正在建立 SSH 连接...</span>
            </div>
          ) : (
            <>
              <p>{connectionFailure || (passwordPrompt ? '请输入连接密码' : '尚未连接服务器')}</p>
              <div className="session-connection-actions">
                <Button
                  icon={<AppIcon name="reload" />}
                  onClick={() => connection && void handleConnect(connection)}
                >
                  重新连接
                </Button>
              </div>
            </>
          )}
        </div>
        <PasswordPromptModal
          visible={Boolean(passwordPrompt)}
          connection={passwordPrompt}
          loading={passwordLoading}
          errorMessage={passwordPromptError}
          onCancel={handlePasswordPromptCancel}
          onSubmit={handlePasswordPromptSubmit}
        />
      </>
    )
  }

  return (
    <>
      {editor.view}
      <ConnectionList
        connections={connections}
        handleConnect={handleConnect}
        handleDeleteConnection={handleDeleteConnection}
        handleEditConnection={handleEditConnection}
        onAddSuccess={handleAddConnection}
        connectingId={connectingId}
      />
      <AddConnectionModal
        visible={editModalVisible}
        editingConnection={editingConnection}
        onCancel={closeEditModal}
        onAddSuccess={handleAddConnection}
      />
      <PasswordPromptModal
        visible={Boolean(passwordPrompt)}
        connection={passwordPrompt}
        loading={passwordLoading}
        errorMessage={passwordPromptError}
        onCancel={handlePasswordPromptCancel}
        onSubmit={handlePasswordPromptSubmit}
      />
    </>
  )
}

export default FileBrowserPanel
