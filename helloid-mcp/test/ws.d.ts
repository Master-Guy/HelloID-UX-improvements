// ws comes with puppeteer-core (no types installed): only what test/chrome.test.ts uses.
declare module 'ws' {
  import type { AddressInfo } from 'node:net';
  export interface WebSocket {
    on(event: 'message', listener: (data: unknown) => void): void;
    send(data: string): void;
    terminate(): void;
  }
  export class WebSocketServer {
    constructor(options: { port: number; host?: string });
    clients: Set<WebSocket>;
    once(event: 'listening', listener: () => void): void;
    on(event: 'connection', listener: (socket: WebSocket) => void): void;
    address(): AddressInfo | string | null;
    close(callback?: () => void): void;
  }
}
