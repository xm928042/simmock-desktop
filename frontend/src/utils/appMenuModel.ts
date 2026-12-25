export type DesktopMenuAction =
  | 'new_request'
  | 'open_folder'
  | 'import_export'
  | 'settings'
  | 'app_quit'
  | 'edit_undo'
  | 'edit_redo'
  | 'edit_cut'
  | 'edit_copy'
  | 'edit_paste'
  | 'edit_select_all'
  | 'command_palette'
  | 'toggle_sidebar'
  | 'toggle_traffic'
  | 'toggle_theme'
  | 'toggle_mock'
  | 'capture_open_module'
  | 'capture_toggle_proxy'
  | 'capture_toggle_system_proxy'
  | 'capture_toggle_recording'
  | 'capture_toggle_breakpoints'
  | 'capture_resume_all'
  | 'capture_clear'
  | 'capture_cert_guide'
  | 'capture_settings'
  | 'window_minimize'
  | 'window_toggle_maximize'
  | 'window_close'
  | 'open_logs_dir'
  | 'open_shortcuts'
  | 'open_about'

export interface DesktopMenuItem {
  type: 'item'
  id: DesktopMenuAction
  label: string
  shortcut?: string
  checked?: boolean
  disabled?: boolean
}

export interface DesktopMenuSeparator {
  type: 'separator'
  id: string
}

export type DesktopMenuEntry = DesktopMenuItem | DesktopMenuSeparator

export interface DesktopMenuGroup {
  id: 'file' | 'edit' | 'view' | 'mock' | 'capture' | 'window' | 'help'
  label: string
  items: DesktopMenuEntry[]
}

export interface DesktopMenuBarContext {
  t: (key: string) => string
  hasWorkspace: boolean
  hasSidebar: boolean
  sidebarVisible: boolean
  trafficDrawerOpen: boolean
  theme: 'dark' | 'light'
  mockRunning: boolean
  captureRunning: boolean
  systemProxyEnabled: boolean
  recordingPaused: boolean
  breakpointsEnabled: boolean
  pendingCount: number
  isMaximized: boolean
}

function sep(id: string): DesktopMenuSeparator {
  return { type: 'separator', id }
}

export function buildDesktopMenuBar(ctx: DesktopMenuBarContext): DesktopMenuGroup[] {
  const { t } = ctx
  return [
    {
      id: 'file',
      label: t('menuBar.file'),
      items: [
        { type: 'item', id: 'new_request', label: t('menuBar.newRequest'), shortcut: 'Ctrl+N' },
        { type: 'item', id: 'open_folder', label: t('menuBar.openFolder'), shortcut: 'Ctrl+O' },
        sep('file-1'),
        { type: 'item', id: 'import_export', label: t('menuBar.importExport') },
        sep('file-2'),
        { type: 'item', id: 'settings', label: t('menuBar.settings'), shortcut: 'Ctrl+,' },
        sep('file-3'),
        { type: 'item', id: 'app_quit', label: t('menuBar.quit'), shortcut: 'Ctrl+Q' },
      ],
    },
    {
      id: 'edit',
      label: t('menuBar.edit'),
      items: [
        { type: 'item', id: 'edit_undo', label: t('menuBar.undo'), shortcut: 'Ctrl+Z' },
        { type: 'item', id: 'edit_redo', label: t('menuBar.redo'), shortcut: 'Ctrl+Shift+Z' },
        sep('edit-1'),
        { type: 'item', id: 'edit_cut', label: t('menuBar.cut'), shortcut: 'Ctrl+X' },
        { type: 'item', id: 'edit_copy', label: t('menuBar.copy'), shortcut: 'Ctrl+C' },
        { type: 'item', id: 'edit_paste', label: t('menuBar.paste'), shortcut: 'Ctrl+V' },
        sep('edit-2'),
        { type: 'item', id: 'edit_select_all', label: t('menuBar.selectAll'), shortcut: 'Ctrl+A' },
      ],
    },
    {
      id: 'view',
      label: t('menuBar.view'),
      items: [
        {
          type: 'item',
          id: 'command_palette',
          label: t('menuBar.commandPalette'),
          shortcut: 'Ctrl+K',
        },
        sep('view-1'),
        {
          type: 'item',
          id: 'toggle_sidebar',
          label: t('menuBar.toggleSidebar'),
          shortcut: 'Ctrl+\\',
          checked: ctx.hasSidebar && ctx.sidebarVisible,
          disabled: !ctx.hasSidebar,
        },
        {
          type: 'item',
          id: 'toggle_traffic',
          label: t('menuBar.toggleTraffic'),
          shortcut: 'Ctrl+J',
          checked: ctx.trafficDrawerOpen,
        },
        sep('view-2'),
        {
          type: 'item',
          id: 'toggle_theme',
          label:
            ctx.theme === 'dark' ? t('menuBar.toggleThemeLight') : t('menuBar.toggleThemeDark'),
        },
      ],
    },
    {
      id: 'mock',
      label: t('menuBar.mock'),
      items: [
        {
          type: 'item',
          id: 'toggle_mock',
          label: t('menuBar.toggleMock'),
          checked: ctx.mockRunning,
          disabled: !ctx.hasWorkspace,
        },
      ],
    },
    {
      id: 'capture',
      label: t('menuBar.capture'),
      items: [
        {
          type: 'item',
          id: 'capture_open_module',
          label: t('menuBar.captureOpenModule'),
          shortcut: 'Ctrl+Shift+C',
        },
        sep('capture-1'),
        {
          type: 'item',
          id: 'capture_toggle_proxy',
          label: t('menuBar.captureToggleProxy'),
          shortcut: 'Ctrl+Shift+P',
          checked: ctx.captureRunning,
        },
        {
          type: 'item',
          id: 'capture_toggle_system_proxy',
          label: t('menuBar.captureToggleSystemProxy'),
          shortcut: 'Ctrl+Shift+Y',
          checked: ctx.systemProxyEnabled,
        },
        {
          type: 'item',
          id: 'capture_toggle_recording',
          label: t('menuBar.captureToggleRecording'),
          checked: ctx.recordingPaused,
        },
        sep('capture-2'),
        {
          type: 'item',
          id: 'capture_toggle_breakpoints',
          label: t('menuBar.captureToggleBreakpoints'),
          shortcut: 'Ctrl+Shift+B',
          checked: ctx.breakpointsEnabled,
        },
        {
          type: 'item',
          id: 'capture_resume_all',
          label: t('menuBar.captureResumeAll'),
          disabled: ctx.pendingCount <= 0,
        },
        sep('capture-3'),
        { type: 'item', id: 'capture_clear', label: t('menuBar.captureClear') },
        { type: 'item', id: 'capture_cert_guide', label: t('menuBar.captureCertGuide') },
        { type: 'item', id: 'capture_settings', label: t('menuBar.captureSettings') },
      ],
    },
    {
      id: 'window',
      label: t('menuBar.window'),
      items: [
        { type: 'item', id: 'window_minimize', label: t('menuBar.minimize') },
        {
          type: 'item',
          id: 'window_toggle_maximize',
          label: ctx.isMaximized ? t('menuBar.restore') : t('menuBar.maximize'),
        },
        sep('window-1'),
        { type: 'item', id: 'window_close', label: t('menuBar.closeWindow') },
      ],
    },
    {
      id: 'help',
      label: t('menuBar.help'),
      items: [
        { type: 'item', id: 'open_logs_dir', label: t('menuBar.openLogsDir') },
        { type: 'item', id: 'open_shortcuts', label: t('menuBar.shortcuts') },
        sep('help-1'),
        { type: 'item', id: 'open_about', label: t('menuBar.about') },
      ],
    },
  ]
}
