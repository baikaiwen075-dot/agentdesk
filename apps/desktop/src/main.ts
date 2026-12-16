import { app, BrowserWindow, dialog, Menu, nativeImage, Notification, screen, shell, Tray } from 'electron';
import { DaemonHost } from './daemon-host.js';
import { loadIcons } from './icons.js';
import { DesktopNotifications } from './notifications.js';
import { loadBounds, logDesktop, resolvePaths, saveBounds } from './paths.js';

app.setName('AgentDesk');
app.setAppUserModelId('com.agentdesk.desktop');
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  runDesktop();
}

function runDesktop() {
  const paths = resolvePaths(app.isPackaged, process.resourcesPath);
  const host = new DaemonHost(paths);
  const notices = new DesktopNotifications();
  const log = (message: string) => logDesktop(paths.logPath, message);
  let window: BrowserWindow | undefined;
  let tray: Tray | undefined;
  let isQuitting = false;
  let starting = true;
  let openRequested = !process.argv.includes('--background');
  const icons = loadIcons();
  const normal = nativeImage.createFromBuffer(icons.tray);
  const alert = nativeImage.createFromBuffer(icons.alert);

  function showWindow() {
    if (isQuitting) return;
    if (starting) { openRequested = true; return; }
    const { url } = host.getStatus();
    if (!url) {
      dialog.showErrorBox('AgentDesk', '本机服务未启动，请检查 relay.env 后在托盘菜单中选择「重启本机服务」。');
      return;
    }
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return;
    }
    const areas = [screen.getPrimaryDisplay().workArea, ...screen.getAllDisplays().map(display => display.workArea)];
    const win = new BrowserWindow({
      ...loadBounds(paths.statePath, areas), title: 'AgentDesk', icon: nativeImage.createFromBuffer(icons.window),
      autoHideMenuBar: true, backgroundColor: '#0b0e17',
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    window = win;
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => log('无法打开外部链接'));
      return { action: 'deny' };
    });
    const guard = (event: { url: string; preventDefault(): void }) => {
      if (!URL.canParse(event.url) || new URL(event.url).origin !== host.getStatus().url) event.preventDefault();
    };
    win.webContents.on('will-navigate', guard);
    win.webContents.on('will-redirect', guard);
    // Set credentials only on this window's daemon requests. Keep tokens out of URLs and localStorage.
    const { id, session } = win.webContents;
    session.webRequest.onBeforeSendHeaders((details, done) => {
      if (details.webContentsId === id) Object.assign(details.requestHeaders, host.headersFor(details.url));
      done({ requestHeaders: details.requestHeaders });
    });
    win.on('close', () => {
      try { saveBounds(paths.statePath, win.getNormalBounds()); }
      catch { log('无法保存窗口位置'); }
      // Let Electron destroy the window and release its renderer.
    });
    win.on('closed', () => {
      if (window !== win) return;
      session.webRequest.onBeforeSendHeaders(null);
      window = undefined;
    });
    void win.loadURL(url).catch(() => { if (!win.isDestroyed()) log('控制台加载失败'); });
  }

  const login = {
    path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
    args: app.isPackaged ? ['--background'] : [app.getAppPath(), '--background'],
  };

  function updateTray() {
    if (!tray || isQuitting) return;
    const { mode, url, relayConfigured, pendingApprovals } = host.getStatus();
    const status = starting ? '正在启动' : mode === 'stopped' ? '本机服务未启动'
      : mode === 'attached' ? '已附着外部 Daemon'
      : mode === 'cloud-worker' ? '云端主控 · 本机算力节点在线'
      : '本机在线 · ' + (relayConfigured ? '已配置远程中继' : '仅本机模式');
    const pending = '待审批请求：' + pendingApprovals + ' 条';
    tray.setImage(pendingApprovals ? alert : normal);
    tray.setToolTip('AgentDesk · ' + status + '\n' + pending);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开 AgentDesk 控制台', click: showWindow },
      { label: '状态：' + status, enabled: false },
      { label: pending, enabled: pendingApprovals > 0, click: showWindow },
      { type: 'separator' },
      { label: '在默认浏览器中打开', enabled: !!url && !starting, click: () => {
        if (url) void shell.openExternal(url).catch(() => log('无法打开浏览器'));
      } },
      { label: '打开配置与数据目录 (~/.agentdesk)', click: () => { void shell.openPath(paths.dataDir); } },
      {
        label: '开机自动静默启动', type: 'checkbox', enabled: process.platform === 'win32',
        checked: process.platform === 'win32' && app.getLoginItemSettings(login).openAtLogin,
        click: item => {
          app.setLoginItemSettings({ ...login, openAtLogin: item.checked });
          updateTray();
        },
      },
      { label: '重启本机服务', enabled: !starting, click: () => { void startService(true); } },
      { type: 'separator' },
      { label: '彻底退出 AgentDesk', click: () => app.quit() },
    ]));
  }

  async function startService(restart: boolean) {
    if (isQuitting || (restart && starting)) return;
    starting = true;
    try {
      updateTray();
      const status = restart ? await host.restart() : await host.start();
      if (isQuitting) return;
      log('服务已就绪 ' + status.mode);
      if (window && !window.isDestroyed() && status.url) void window.loadURL(status.url).catch(() => log('刷新控制台失败'));
    } catch (error) {
      const message = error instanceof Error && /^(端口 |本机服务端口|AGENTDESK_)/.test(error.message)
        ? error.message : '启动本机服务失败，请检查 relay.env 配置和数据目录权限。';
      log(message);
      if (!isQuitting && (openRequested || restart)) dialog.showErrorBox('AgentDesk', message);
    } finally {
      starting = false;
      updateTray();
    }
    if (openRequested && host.getStatus().url) {
      openRequested = false;
      showWindow();
    }
  }

  host.onPendingChanged(updateTray);
  host.subscribe(event => {
    if (isQuitting) return;
    const notice = notices.next(event, !!window && !window.isDestroyed() && window.isFocused());
    if (!notice || !Notification.isSupported()) return;
    const notification = new Notification({ ...notice, body: notice.body.replace(/\s+/g, ' ').slice(0, 160) });
    notification.on('click', showWindow);
    notification.show();
  });
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => { /* Remain available from the tray. */ });
  app.on('before-quit', event => {
    event.preventDefault();
    if (isQuitting) return;
    isQuitting = true;
    if (window && !window.isDestroyed()) window.close();
    if (tray && !tray.isDestroyed()) tray.destroy();
    void host.stop().then(() => {
      log('已退出');
      app.exit(0);
    }, () => {
      log('关闭本机服务失败');
      app.exit(1);
    });
  });
  void app.whenReady().then(() => {
    if (isQuitting) return;
    log('启动 AgentDesk');
    tray = new Tray(normal);
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
    return startService(false);
  }).catch(() => {
    log('托盘初始化失败');
    app.quit();
  });
}
