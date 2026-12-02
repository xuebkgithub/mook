import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import Modal from '../components/Modal'
import AiPanel from '../components/AiPanel'
import CommonCommands from '../components/CommonCommands'
import ServerInfo from '../components/ServerInfo'
import FileManager from '../components/FileManager'
import TerminalTab from '../terminal/TerminalTab'
import { useServers } from '../store/servers'
import { useAiPanel } from '../store/aiPanel'
import { useI18n } from '../utils/i18n'
import {
  AlertIcon,
  CheckCircleIcon,
  CommandIcon,
  CopyIcon,
  FolderOpenIcon,
  GithubIcon,
  PanelLeftIcon,
  PanelRightIcon,
  PlusIcon,
  ServerIcon,
  SparklesIcon,
  TerminalIcon,
  XIcon,
} from '../components/icons'
import VersionText from '../components/VersionText'

interface TabInfo {
  key: number
  serverId: number
  name: string
  // 同一主机下的第几个终端（从 1 起）。同主机可开多个终端，各自是独立的 SSH 会话
  seq: number
  // 用户自定义的标签名（双击标签重命名）；为空则用默认名
  label?: string
}

const LABEL_MAX = 30

// 默认显示名：同主机的第 2 个起带序号，如「web-01 (2)」
const defaultTitle = (t: TabInfo) => (t.seq > 1 ? `${t.name} (${t.seq})` : t.name)
// 标签显示名：优先用自定义名
const tabTitle = (t: TabInfo) => t.label || defaultTitle(t)

// 该主机下未被占用的最小序号
function nextSeq(tabs: TabInfo[], serverId: number): number {
  const used = new Set(tabs.filter((t) => t.serverId === serverId).map((t) => t.seq))
  let n = 1
  while (used.has(n)) n++
  return n
}

const LS_TABS = 'mook.terminal.tabs'
const LS_ACTIVE = 'mook.terminal.active'

function loadTabs(): TabInfo[] {
  try {
    const raw = localStorage.getItem(LS_TABS)
    if (!raw) return []
    const arr = JSON.parse(raw) as TabInfo[]
    if (!Array.isArray(arr)) return []
    const valid = arr.filter((t) => t && typeof t.serverId === 'number' && typeof t.name === 'string')
    // 规范化旧数据：key 缺失 / 重复的重新发号（key 是命令发送与 AI 对话的归属依据，必须唯一），
    // seq 缺失 / 重复的按主机重新分配
    const keys = new Set<number>()
    let maxKey = valid.reduce(
      (m, t) => (Number.isInteger(t.key) && t.key > m ? t.key : m),
      0,
    )
    const out: TabInfo[] = []
    for (const t of valid) {
      let key = t.key
      if (!Number.isInteger(key) || key <= 0 || keys.has(key)) key = ++maxKey
      keys.add(key)
      const seqOk =
        Number.isInteger(t.seq) &&
        t.seq > 0 &&
        !out.some((o) => o.serverId === t.serverId && o.seq === t.seq)
      const label = typeof t.label === 'string' ? t.label.trim().slice(0, LABEL_MAX) : ''
      out.push({
        key,
        serverId: t.serverId,
        name: t.name,
        seq: seqOk ? t.seq : nextSeq(out, t.serverId),
        ...(label ? { label } : {}),
      })
    }
    return out
  } catch {
    return []
  }
}

export default function Terminal({ serverId }: { serverId?: string }) {
  const t = useI18n()
  const navigate = useNavigate()
  const servers = useServers((s) => s.servers)
  const load = useServers((s) => s.load)

  const [tabs, setTabs] = useState<TabInfo[]>(loadTabs)
  const [active, setActive] = useState<number>(() => {
    const t = loadTabs()
    try {
      const a = Number(localStorage.getItem(LS_ACTIVE))
      return a >= 0 && a < t.length ? a : 0
    } catch {
      return 0
    }
  })
  const [pickerOpen, setPickerOpen] = useState(false)
  // 正在重命名的标签（双击标签名进入）
  const [renaming, setRenaming] = useState<{ key: number; value: string } | null>(null)
  const renameCancelled = useRef(false)
  // 左侧栏：默认打开，显示服务器信息 / 文件管理
  const [leftOpen, setLeftOpen] = useState(true)
  const [leftTab, setLeftTab] = useState<'info' | 'files'>('info')
  // 右侧栏：默认打开并显示「常用命令」
  const [sideOpen, setSideOpen] = useState(true)
  const [sideTab, setSideTab] = useState<'commands' | 'ai'>('commands')
  const [toast, setToast] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null)

  // 新标签的 key 从已恢复标签的最大 key 之后继续发号，避免刷新后与旧标签重复
  const keyRef = useRef(tabs.reduce((m, t) => Math.max(m, t.key), 0))
  const execRef = useRef<Map<number, (cmd: string) => boolean>>(new Map())
  const toastTimer = useRef<number | undefined>(undefined)

  useEffect(() => {
    load()
  }, [load])

  // 持久化标签页，刷新后自动恢复
  useEffect(() => {
    try {
      localStorage.setItem(LS_TABS, JSON.stringify(tabs))
    } catch {
      /* ignore */
    }
  }, [tabs])
  useEffect(() => {
    try {
      localStorage.setItem(LS_ACTIVE, String(active))
    } catch {
      /* ignore */
    }
  }, [active])

  // 根据 URL 中的 serverId 打开/激活标签（首次进入与跨服务器跳转）
  useEffect(() => {
    if (serverId && servers.length > 0) {
      const s = servers.find((x) => x.id === Number(serverId))
      if (s) activateOrOpen(s.id, s.name)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId, servers])

  const showToast = useCallback((msg: string, type: 'ok' | 'err' = 'ok') => {
    setToast({ type, msg })
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 2600)
  }, [])

  // 新开一个终端（同一主机可重复打开）。插在该主机最后一个标签之后，同主机的标签相邻
  const openNew = (sid: number, name: string) => {
    let last = -1
    tabs.forEach((t, i) => {
      if (t.serverId === sid) last = i
    })
    const at = last >= 0 ? last + 1 : tabs.length
    keyRef.current += 1
    const tab: TabInfo = { key: keyRef.current, serverId: sid, name, seq: nextSeq(tabs, sid) }
    setTabs([...tabs.slice(0, at), tab, ...tabs.slice(at)])
    setActive(at)
  }

  // 从服务器页跳转过来：该主机已有终端则只激活，没有才新开
  const activateOrOpen = (sid: number, name: string) => {
    // 当前标签已是这台主机：不动，避免服务器列表刷新时把用户从「(2)」拽回第一个
    if (tabs[active]?.serverId === sid) return
    const idx = tabs.findIndex((t) => t.serverId === sid)
    if (idx >= 0) {
      setActive(idx)
      return
    }
    openNew(sid, name)
  }

  // 提交重命名：留空或与默认名相同则恢复默认名。只改显示名，不影响会话
  const commitRename = () => {
    const r = renaming
    setRenaming(null)
    if (!r || renameCancelled.current) return
    const label = r.value.trim().slice(0, LABEL_MAX)
    setTabs((prev) =>
      prev.map((t) => {
        if (t.key !== r.key) return t
        const { label: _old, ...rest } = t
        return label && label !== defaultTitle(t) ? { ...rest, label } : rest
      }),
    )
  }

  const closeTab = (key: number) => {
    const idx = tabs.findIndex((t) => t.key === key)
    if (idx < 0) return
    execRef.current.delete(key)
    // 关闭该终端标签：删除它自己的 AI 对话（每个标签的 AI 状态互相独立）
    useAiPanel.getState().remove(key)
    const next = tabs.filter((t) => t.key !== key)
    if (next.length === 0) {
      setTabs([])
      setActive(0)
      navigate('/')
      return
    }
    let newActive = active
    if (active >= next.length) newActive = next.length - 1
    else if (idx < active) newActive = active - 1
    setTabs(next)
    setActive(newActive)
  }

  const registerExec = useCallback((key: number, fn: (cmd: string) => boolean) => {
    execRef.current.set(key, fn)
  }, [])

  const unregisterExec = useCallback((key: number) => {
    execRef.current.delete(key)
  }, [])

  const runCommand = useCallback(
    (cmd: string) => {
      const tab = tabs[active]
      if (!tab) {
        showToast('请先打开一个终端会话', 'err')
        return
      }
      const fn = execRef.current.get(tab.key)
      if (!fn) {
        showToast('终端尚未就绪，请稍候', 'err')
        return
      }
      // 仅在真正写入终端成功时才提示「已发送」，避免连接未就绪时误报成功
      const sent = fn(cmd)
      if (sent) {
        showToast(`已发送：${cmd.trim().split('\n')[0]}`)
      } else {
        showToast('终端连接未就绪，命令未发送，请稍后重试', 'err')
      }
    },
    [tabs, active, showToast],
  )

  // 终端连接断开时删除该标签的 AI 对话
  const onDisconnect = useCallback((tabKey: number) => {
    useAiPanel.getState().remove(tabKey)
  }, [])

  const activeTab = tabs[active]
  const activeServerId = activeTab ? activeTab.serverId : null

  return (
    <div className="flex h-full flex-col bg-canvas">
      {/* 标签栏 */}
      <div className="flex h-10 shrink-0 items-stretch border-b border-line bg-panel/90">
        <div className="flex shrink-0 items-center border-r border-line px-1.5">
          <button
            onClick={() => setLeftOpen((v) => !v)}
            className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors duration-150 ${
              leftOpen ? 'bg-raise text-accent' : 'text-soft hover:bg-panel-2 hover:text-ink'
            }`}
            title={leftOpen ? '收起左侧栏（服务器信息 / 文件）' : '展开左侧栏（服务器信息 / 文件）'}
          >
            <PanelLeftIcon size={15} />
          </button>
        </div>

        <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto">
          {tabs.map((t, i) => (
            <div
              key={t.key}
              onClick={() => setActive(i)}
              role="tab"
              aria-selected={i === active}
              className={`group flex shrink-0 cursor-pointer items-center gap-2 border-r border-line px-3.5 text-[13px] transition-colors duration-150 ${
                i === active
                  ? 'border-t-2 border-t-accent bg-canvas text-ink'
                  : 'text-soft hover:bg-panel-2 hover:text-ink'
              }`}
            >
              <TerminalIcon size={13} className={i === active ? 'text-accent' : 'text-faint'} />
              {renaming?.key === t.key ? (
                <input
                  autoFocus
                  value={renaming.value}
                  maxLength={LABEL_MAX}
                  onFocus={(e) => e.currentTarget.select()}
                  onChange={(e) => setRenaming({ key: t.key, value: e.target.value })}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    e.stopPropagation()
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'Enter') e.currentTarget.blur()
                    if (e.key === 'Escape') {
                      renameCancelled.current = true
                      e.currentTarget.blur()
                    }
                  }}
                  placeholder={defaultTitle(t)}
                  aria-label="标签名称"
                  className="w-[10rem] rounded border border-accent/40 bg-canvas px-1.5 py-0.5 text-[13px] text-ink outline-none placeholder:text-faint"
                />
              ) : (
                <span
                  className="max-w-[10rem] truncate"
                  title={`${tabTitle(t)}（双击重命名）`}
                  onDoubleClick={(e) => {
                    e.stopPropagation()
                    renameCancelled.current = false
                    setRenaming({ key: t.key, value: tabTitle(t) })
                  }}
                >
                  {tabTitle(t)}
                </span>
              )}
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  openNew(t.serverId, t.name)
                }}
                className={`rounded p-0.5 text-faint transition-opacity duration-150 hover:bg-raise hover:text-ink focus-visible:opacity-100 ${
                  i === active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                }`}
                title="再开一个该主机的终端"
                aria-label={`再开一个 ${t.name} 的终端`}
              >
                <CopyIcon size={12} />
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation()
                  closeTab(t.key)
                }}
                className="rounded p-0.5 text-faint transition-colors duration-150 hover:bg-raise hover:text-ink"
                title="关闭标签"
                aria-label={`关闭 ${tabTitle(t)}`}
              >
                <XIcon size={13} />
              </button>
            </div>
          ))}
          <button
            onClick={() => setPickerOpen(true)}
            className="flex shrink-0 cursor-pointer items-center gap-1 px-3.5 text-[13px] text-soft transition-colors duration-150 hover:bg-panel-2 hover:text-ink"
            title="打开新的终端"
          >
            <PlusIcon size={14} />
          </button>
          {tabs.length === 0 && (
            <span className="flex items-center px-3 text-xs text-faint">{t('noTerminals')}</span>
          )}
        </div>

        <div className="flex shrink-0 items-center border-l border-line px-1.5">
          <button
            onClick={() => setSideOpen((v) => !v)}
            className={`flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors duration-150 ${
              sideOpen ? 'bg-raise text-accent' : 'text-soft hover:bg-panel-2 hover:text-ink'
            }`}
            title={sideOpen ? '收起右侧栏（常用命令 / AI）' : '展开右侧栏（常用命令 / AI）'}
          >
            <PanelRightIcon size={15} />
          </button>
        </div>
      </div>

      {/* 主体 */}
      <div className="flex min-h-0 flex-1">
        {/* 左侧栏：服务器信息 + 文件管理 */}
        {leftOpen && (
          <aside className="flex w-72 shrink-0 flex-col border-r border-line bg-panel">
            <div className="grid shrink-0 grid-cols-2 gap-1 border-b border-line p-2">
              <button
                onClick={() => setLeftTab('info')}
                title={t('serverInfo')}
                className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  leftTab === 'info'
                    ? 'bg-accent-dim text-accent-bright'
                    : 'text-soft hover:bg-panel-2 hover:text-ink'
                }`}
              >
                <ServerIcon size={13} />
                {t('serverInfo')}
              </button>
              <button
                onClick={() => setLeftTab('files')}
                title={t('fileManager')}
                className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  leftTab === 'files'
                    ? 'bg-accent-dim text-accent-bright'
                    : 'text-soft hover:bg-panel-2 hover:text-ink'
                }`}
              >
                <FolderOpenIcon size={13} />
                {t('fileManager')}
              </button>
            </div>
            <div className="min-h-0 flex-1">
              {leftTab === 'info' ? (
                <ServerInfo serverId={activeServerId} onError={(msg) => showToast(msg, 'err')} />
              ) : (
                <FileManager serverId={activeServerId} />
              )}
            </div>
          </aside>
        )}

        <div className="min-w-0 flex-1">
          {tabs.length === 0 ? (
            <div className="flex h-full min-w-0 items-center justify-center overflow-y-auto p-4">
              <div className="flex w-full max-w-md flex-col items-center gap-4 rounded-2xl border border-dashed border-line-strong bg-panel/40 px-6 py-10 text-center sm:px-10 sm:py-12">
                <span className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-accent/20 bg-accent-dim text-accent">
                  <TerminalIcon size={26} />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-ink">{t('noTerminalOpen')}</p>
                </div>
                <button
                  className="btn-primary shrink-0"
                  onClick={() => setPickerOpen(true)}
                  title={t('selectServer')}
                >
                  <ServerIcon size={15} /> {t('selectServer')}
                </button>
              </div>
            </div>
          ) : (
            // 所有标签页常驻挂载，切换时仅通过 CSS 显隐，保证 SSH 会话与历史记录不丢失
            tabs.map((t, i) => (
              <div key={t.key} className={i === active ? 'h-full' : 'hidden'}>
                <TerminalTab
                  tabKey={t.key}
                  serverId={t.serverId}
                  serverName={tabTitle(t)}
                  registerExec={registerExec}
                  unregisterExec={unregisterExec}
                  onDisconnect={onDisconnect}
                />
              </div>
            ))
          )}
        </div>

        {/* 右侧栏：常用命令（默认）+ AI 助手 */}
        {sideOpen && (
          <aside className="flex w-[20rem] shrink-0 flex-col border-l border-line bg-panel">
            <div className="grid shrink-0 grid-cols-2 gap-1 border-b border-line p-2">
              <button
                onClick={() => setSideTab('commands')}
                title={t('commonCommands')}
                className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  sideTab === 'commands'
                    ? 'bg-accent-dim text-accent-bright'
                    : 'text-soft hover:bg-panel-2 hover:text-ink'
                }`}
              >
                <CommandIcon size={13} />
                {t('commonCommands')}
              </button>
              <button
                onClick={() => setSideTab('ai')}
                title={t('aiAssistant')}
                className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors duration-150 ${
                  sideTab === 'ai'
                    ? 'bg-accent-dim text-accent-bright'
                    : 'text-soft hover:bg-panel-2 hover:text-ink'
                }`}
              >
                <SparklesIcon size={13} />
                {t('aiAssistant')}
              </button>
            </div>
            <div className="min-h-0 flex-1">
              {sideTab === 'commands' ? (
                <CommonCommands onRun={runCommand} serverId={activeServerId} />
              ) : (
                <AiPanel onRun={runCommand} ownerKey={activeTab?.key ?? null} />
              )}
            </div>
          </aside>
        )}
      </div>

      {/* 服务器选择 */}
      <Modal
        open={pickerOpen}
        title={t('selectServer')}
        description="选择一个服务器打开新的终端标签"
        onClose={() => setPickerOpen(false)}
      >
        <div className="max-h-80 space-y-2 overflow-y-auto">
          {servers.length === 0 && (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line-strong py-8 text-center">
              <ServerIcon size={22} className="text-faint" />
              <p className="text-[13px] text-soft">暂无服务器，请先到「服务器」页添加。</p>
            </div>
          )}
          {servers.map((s) => {
            const opened = tabs.filter((t) => t.serverId === s.id).length
            return (
              <button
                key={s.id}
                onClick={() => {
                  openNew(s.id, s.name)
                  setPickerOpen(false)
                }}
                title={opened > 0 ? `再开一个 ${s.name} 的终端` : `打开 ${s.name} 的终端`}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-line bg-panel-2 px-3.5 py-2.5 text-left text-[13px] transition-colors duration-150 hover:border-line-strong hover:bg-raise"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ServerIcon size={15} className="shrink-0 text-accent" />
                  <span className="truncate font-medium text-ink">{s.name}</span>
                  {opened > 0 && (
                    <span className="shrink-0 rounded-full bg-accent-dim px-1.5 py-0.5 text-[11px] text-accent-bright">
                      已打开 {opened} 个
                    </span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-faint">
                  {s.username}@{s.host}:{s.port}
                </span>
              </button>
            )
          })}
        </div>
      </Modal>

      {/* Toast */}
      {toast && (
        <div className="pointer-events-none fixed left-1/2 top-4 z-[70] -translate-x-1/2" role="status">
          <div
            className={`flex max-w-md items-center gap-2 rounded-xl border px-4 py-2.5 text-[13px] shadow-xl shadow-black/40 backdrop-blur ${
              toast.type === 'ok'
                ? 'border-accent/25 bg-panel/95 text-ink'
                : 'border-danger/30 bg-danger-dim/95 text-danger'
            }`}
          >
            {toast.type === 'ok' ? (
              <CheckCircleIcon size={15} className="shrink-0 text-accent" />
            ) : (
              <AlertIcon size={15} className="shrink-0 text-danger" />
            )}
            <span className="min-w-0 break-all">{toast.msg}</span>
          </div>
        </div>
      )}

      {/* 页脚（与服务器页一致） */}
      <footer className="flex shrink-0 items-center justify-center gap-1.5 border-t border-line px-5 py-2.5 text-[11px] text-faint">
        <span>© 2026</span>
        <a
          href="https://github.com/NikoYomi"
          target="_blank"
          rel="noopener noreferrer"
          title="NikoYomi 主页"
          className="transition-colors duration-150 hover:text-ink"
        >
          NikoYomi
        </a>
        <span>· Built with AI assistance ·</span>
        <a
          href="https://github.com/NikoYomi/mook"
          target="_blank"
          rel="noopener noreferrer"
          title="Mook 开源项目地址"
          className="flex items-center text-soft transition-colors duration-150 hover:text-ink"
        >
          <GithubIcon size={13} />
        </a>
        <VersionText />
      </footer>
    </div>
  )
}