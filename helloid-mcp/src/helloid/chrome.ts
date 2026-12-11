// The real Chrome window: started as a plain process, controlled over its DevTools port with a few
// browser-level commands on one WebSocket, and nothing more.
//
// Why no puppeteer: puppeteer.connect sends Target.setAutoAttach (waitForDebuggerOnStart) and
// Target.setDiscoverTargets, so every new tab, frame and worker is attached and paused for a moment,
// even with a targetFilter (it detaches afterwards). The Cloudflare check that login extensions such
// as Dashlane run spots that and refuses ("An unexpected error occurred during the security check").
// Here no page, frame, worker or extension is ever attached: only the browser target is spoken to.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { ChromeDriver } from './browser.ts';
import type { Cookie } from './session.ts';

type Any = any;

/** The DevTools commands this driver sends (all on the browser target, no sessions). */
export const BROWSER_COMMANDS = [
  'Target.getTargets',
  'Target.createTarget',
  'Target.closeTarget',
  'Target.activateTarget',
  'Browser.getWindowForTarget',
  'Browser.setWindowBounds',
  'Browser.close',
  'Storage.getCookies',
  'Storage.setCookies',
] as const;
type BrowserCommand = (typeof BROWSER_COMMANDS)[number];

/** One WebSocket to Chrome's browser endpoint: commands by id, no events subscribed. */
export class BrowserConnection {
  private readonly socket: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: Any) => void; reject: (error: Error) => void }>();
  private closed = false;
  private readonly closeListeners: Array<() => void> = [];

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener('message', (event) => this.receive(String(event.data)));
    socket.addEventListener('close', () => this.onClose());
    socket.addEventListener('error', () => this.onClose());
  }

  static open(endpoint: string, timeoutMs = 10_000): Promise<BrowserConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(endpoint);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error('Chrome\'s DevTools port did not answer.'));
      }, timeoutMs);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new BrowserConnection(socket));
      }, { once: true });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('Cannot connect to Chrome\'s DevTools port.'));
      }, { once: true });
    });
  }

  get isOpen(): boolean {
    return !this.closed;
  }

  send<T = Any>(method: BrowserCommand, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Chrome is not open.'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  onClosed(listener: () => void): void {
    this.closeListeners.push(listener);
  }

  close(): void {
    this.socket.close();
  }

  private receive(text: string): void {
    let message: Any;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    // Only answers: no domain is enabled, so Chrome sends no events
    const waiting = typeof message?.id === 'number' ? this.pending.get(message.id) : undefined;
    if (!waiting) return;
    this.pending.delete(message.id);
    if (message.error) waiting.reject(new Error(`Chrome: ${message.error.message ?? 'error'}`));
    else waiting.resolve(message.result ?? {});
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(new Error('Chrome was closed.'));
    this.pending.clear();
    for (const listener of this.closeListeners) listener();
  }
}

/** The real Chrome, with the shared profile and one tab per environment. */
export class DirectChrome implements ChromeDriver {
  private connection: BrowserConnection | undefined;
  /** Environment key to the tab (target ID) opened for it. */
  private readonly tabs = new Map<string, string>();
  private readonly listeners: Array<() => void> = [];
  private readonly executablePath: string;
  private readonly profileDir: string;

  constructor(options: { executablePath: string; profileDir: string }) {
    this.executablePath = options.executablePath;
    this.profileDir = options.profileDir;
  }

  isOpen(): boolean {
    return this.connection?.isOpen === true;
  }

  /**
   * Chrome is started as a plain process (no puppeteer.launch: it adds --enable-automation and many
   * --disable-* flags, and pages then see navigator.webdriver), then connected to over its DevTools port.
   */
  async launch(): Promise<void> {
    if (this.isOpen()) return;
    mkdirSync(this.profileDir, { recursive: true });
    const portFile = join(this.profileDir, 'DevToolsActivePort');
    rmSync(portFile, { force: true });
    const child = spawn(
      this.executablePath,
      [`--user-data-dir=${this.profileDir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', 'about:blank'],
      { stdio: 'ignore', detached: false, windowsHide: false },
    );
    let exited: Error | undefined;
    child.once('error', (error) => (exited = error));
    child.once('exit', (code) => (exited ??= new Error(`Chrome exited (code ${code}) before it could be connected to.`)));
    const deadline = Date.now() + 30_000;
    let endpoint: string | undefined;
    while (!endpoint) {
      if (exited) throw exited;
      if (Date.now() > deadline) throw new Error('Chrome did not open its DevTools port within 30 seconds.');
      if (existsSync(portFile)) {
        const [port, path] = readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (port && path) endpoint = `ws://127.0.0.1:${port.trim()}${path.trim()}`;
      }
      if (!endpoint) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const connection = await BrowserConnection.open(endpoint);
    this.connection = connection;
    connection.onClosed(() => {
      if (this.connection !== connection) return;
      this.connection = undefined;
      this.tabs.clear();
      for (const listener of this.listeners) listener();
    });
  }

  private requireConnection(): BrowserConnection {
    if (!this.connection?.isOpen) throw new Error('Chrome is not open.');
    return this.connection;
  }

  /** The IDs of the open tabs (normal pages, not extension pages). */
  private async pageTargets(): Promise<Array<{ targetId: string; url: string }>> {
    const { targetInfos } = await this.requireConnection().send<{ targetInfos: Any[] }>('Target.getTargets');
    return targetInfos
      .filter((t) => t.type === 'page' && !String(t.url).startsWith('chrome-extension://'))
      .map((t) => ({ targetId: t.targetId, url: t.url }));
  }

  private async anyTab(): Promise<string> {
    const open = await this.pageTargets();
    const ids = new Set(open.map((t) => t.targetId));
    const own = [...this.tabs.values()].find((id) => ids.has(id));
    if (own) return own;
    if (open[0]) return open[0].targetId;
    const { targetId } = await this.requireConnection().send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    return targetId;
  }

  private async setWindowState(targetId: string, windowState: 'normal' | 'minimized'): Promise<void> {
    const connection = this.requireConnection();
    const { windowId } = await connection.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId });
    await connection.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
  }

  private async focus(targetId: string): Promise<void> {
    await this.setWindowState(targetId, 'normal');
    await this.requireConnection().send('Target.activateTarget', { targetId });
  }

  async openTab(key: string, url: string): Promise<void> {
    const connection = this.requireConnection();
    const open = await this.pageTargets();
    let targetId = this.tabs.get(key);
    if (!targetId || !open.some((t) => t.targetId === targetId)) {
      targetId = (await connection.send<{ targetId: string }>('Target.createTarget', { url })).targetId;
      this.tabs.set(key, targetId);
      // A fresh Chrome starts with one empty tab: close it (navigating it would need attaching)
      const own = new Set(this.tabs.values());
      for (const t of open) {
        if ((t.url === 'about:blank' || t.url === 'chrome://newtab/') && !own.has(t.targetId)) {
          await connection.send('Target.closeTarget', { targetId: t.targetId }).catch(() => {});
        }
      }
    }
    await this.focus(targetId);
  }

  async getCookies(): Promise<Cookie[]> {
    const { cookies } = await this.requireConnection().send<{ cookies: Any[] }>('Storage.getCookies');
    return cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      expires: c.session ? -1 : c.expires,
      httpOnly: c.httpOnly,
      secure: c.secure,
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
    }));
  }

  async setCookies(cookies: Cookie[]): Promise<void> {
    if (cookies.length === 0) return;
    await this.requireConnection().send('Storage.setCookies', {
      cookies: cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        ...(c.expires !== undefined && c.expires >= 0 ? { expires: c.expires } : {}),
      })),
    });
  }

  async showWindow(): Promise<void> {
    await this.focus(await this.anyTab());
  }

  async minimizeWindow(): Promise<void> {
    await this.setWindowState(await this.anyTab(), 'minimized');
  }

  async close(): Promise<void> {
    const connection = this.connection;
    if (!connection?.isOpen) return;
    const gone = new Promise<void>((resolve) => connection.onClosed(resolve));
    await connection.send('Browser.close').catch(() => {});
    await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000))]);
    connection.close();
  }

  onDisconnected(listener: () => void): void {
    this.listeners.push(listener);
  }
}
