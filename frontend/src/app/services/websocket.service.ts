import { Injectable, computed, inject, signal } from '@angular/core';
import { Observable, Subject } from 'rxjs';

import { ABANDONED_SOCKET_CLOSE_CODE, SESSION_REPLACED_CLOSE_CODE } from '../models/signaling';
import { DropMonitorService } from './drop-monitor.service';

export type ConnectionStatus = 'connected' | 'connecting' | 'disconnected' | 'reconnecting';
export type ConnectionQuality = 'good' | 'poor' | 'unstable';

export interface WebSocketMessage {
  type: string;
  [key: string]: any;
}

@Injectable({
  providedIn: 'root'
})
export class WebSocketService {
  private static readonly RECONNECT_DELAYS_MS: readonly number[] = [
    1000, 2000, 4000, 8000, ...Array<number>(10).fill(10000),
  ];
  private static readonly CONNECT_TIMEOUT_MS = 10000;
  private static readonly REJOIN_DEADLINE_MS = 5000;

  private ws?: WebSocket;
  private heartbeatInterval?: number;
  private reconnectTimer?: number;
  private rejoinDeadlineTimer?: number;
  private connectTimer?: number;
  private clientId?: string;
  private socketGeneration = 0;
  private sessionIntent = false;
  private hasCompletedJoin = false;
  private awaitingRejoin = false;
  private terminalIssueEmitted = false;
  private messageQueue: WebSocketMessage[] = [];
  private readonly maxQueueSize = 100;
  private isConnecting = false;
  private readonly activityEvents = ['mousemove', 'keydown', 'click', 'touchstart'];
  private readonly activityHandler = () => this.sendHeartbeat();
  private readonly onlineHandler = () => this.retryPendingReconnect();
  private readonly visibilityHandler = () => {
    if (document.visibilityState === 'visible') this.retryPendingReconnect();
  };
  private readonly dropMonitor = inject(DropMonitorService);

  private readonly connectionStatus = signal<ConnectionStatus>('disconnected');
  private readonly connectionQuality = signal<ConnectionQuality>('good');
  private readonly reconnectAttempts = signal(0);
  private readonly maxReconnectAttempts = WebSocketService.RECONNECT_DELAYS_MS.length;
  private readonly messageSubject = new Subject<WebSocketMessage>();
  private readonly rejoinRequiredSubject = new Subject<void>();
  private readonly terminalIssueSubject = new Subject<string>();

  readonly status = this.connectionStatus.asReadonly();
  readonly quality = this.connectionQuality.asReadonly();
  readonly reconnectAttemptsCount = this.reconnectAttempts.asReadonly();
  readonly isConnected = computed(() => this.connectionStatus() === 'connected');
  readonly messages$ = this.messageSubject.asObservable();
  readonly rejoinRequired$: Observable<void> = this.rejoinRequiredSubject.asObservable();
  readonly terminalIssue$: Observable<string> = this.terminalIssueSubject.asObservable();

  connect(clientId: string): void {
    if (!clientId) return;
    if (this.sessionIntent && this.clientId === clientId) {
      if (this.isConnecting || this.reconnectTimer !== undefined) return;
      if (this.ws && this.ws.readyState !== WebSocket.CLOSED) return;
    }
    if (this.sessionIntent) this.disconnect();

    this.clientId = clientId;
    this.sessionIntent = true;
    this.hasCompletedJoin = false;
    this.awaitingRejoin = false;
    this.terminalIssueEmitted = false;
    this.reconnectAttempts.set(0);
    this.connectionStatus.set('connecting');
    window.addEventListener('online', this.onlineHandler);
    document.addEventListener('visibilitychange', this.visibilityHandler);
    this.createSocket(false);
  }

  sendMessage(message: WebSocketMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(message));
        return;
      } catch {
      }
    }
    if (this.messageQueue.length < this.maxQueueSize) this.messageQueue.push(message);
  }

  getStatus(): ConnectionStatus {
    return this.connectionStatus();
  }

  getQuality(): ConnectionQuality {
    return this.connectionQuality();
  }

  getReconnectAttempts(): number {
    return this.reconnectAttempts();
  }

  getMaxReconnectAttempts(): number {
    return this.maxReconnectAttempts;
  }

  getSocketGeneration(): number {
    return this.socketGeneration;
  }

  isSocketGenerationCurrent(generation: number): boolean {
    return this.sessionIntent && this.socketGeneration === generation && this.ws?.readyState === WebSocket.OPEN;
  }

  acknowledgeRejoin(): void {
    if (!this.sessionIntent || this.ws?.readyState !== WebSocket.OPEN) return;
    this.hasCompletedJoin = true;
    this.clearRejoinDeadline();
    this.awaitingRejoin = false;
    this.reconnectAttempts.set(0);
    this.connectionStatus.set('connected');
    this.dropMonitor.noteConnected();
    this.dropMonitor.end();
  }

  startHeartbeat(): void {
    if (this.heartbeatInterval !== undefined) clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = window.setInterval(() => this.sendHeartbeat(), 30000);
  }

  setupActivityTracking(): void {
    this.activityEvents.forEach(event => document.addEventListener(event, this.activityHandler, { passive: true }));
  }

  disconnect(): void {
    this.sessionIntent = false;
    this.clientId = undefined;
    this.hasCompletedJoin = false;
    this.awaitingRejoin = false;
    this.isConnecting = false;
    this.clearReconnectTimer();
    this.clearRejoinDeadline();
    this.clearConnectTimer();
    this.stopWatchingForRecovery();
    this.socketGeneration++;
    if (this.heartbeatInterval !== undefined) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = undefined;
    }
    this.activityEvents.forEach(event => document.removeEventListener(event, this.activityHandler));

    const socket = this.ws;
    this.ws = undefined;
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        try {
          socket.close(1000, 'User left room');
        } catch {
        }
      }
    }
    this.messageQueue = [];
    this.connectionStatus.set('disconnected');
    this.connectionQuality.set('good');
    this.reconnectAttempts.set(0);
  }

  private createSocket(isReplacement: boolean): void {
    if (!this.sessionIntent || !this.clientId) return;
    this.isConnecting = true;
    this.connectionStatus.set(isReplacement ? 'reconnecting' : 'connecting');
    const generation = ++this.socketGeneration;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.getSocketUrl(this.clientId));
    } catch {
      this.isConnecting = false;
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;
    this.scheduleConnectTimeout(socket, generation);
    socket.onopen = () => {
      if (!this.isCurrentSocket(socket, generation)) return;
      this.clearConnectTimer();
      this.isConnecting = false;
      this.connectionQuality.set('good');
      if (!isReplacement) {
        this.flushMessageQueue(socket, generation);
        this.connectionStatus.set('connected');
        return;
      }
      if (!this.hasCompletedJoin) {
        this.messageQueue = this.messageQueue.filter(message => message.type === 'heartbeat');
        this.flushMessageQueue(socket, generation);
        this.awaitingRejoin = false;
        this.connectionStatus.set('connected');
        this.rejoinRequiredSubject.next();
        return;
      }
      this.messageQueue = this.messageQueue.filter(message => message.type === 'heartbeat');
      this.flushMessageQueue(socket, generation);
      this.awaitingRejoin = true;
      this.scheduleRejoinDeadline(socket, generation);
      this.connectionStatus.set('reconnecting');
      this.rejoinRequiredSubject.next();
    };
    socket.onmessage = event => {
      if (!this.isCurrentSocket(socket, generation)) return;
      if (event.data === 'ping') {
        this.dropMonitor.noteConnected();
        if (socket.readyState === WebSocket.OPEN) socket.send('pong');
        return;
      }
      try {
        this.messageSubject.next(JSON.parse(event.data));
      } catch {
      }
    };
    socket.onerror = () => {
      if (!this.isCurrentSocket(socket, generation)) return;
      this.connectionQuality.set('poor');
      if (this.handleSocketFailure(socket, generation)) {
        socket.onclose = event => this.dropMonitor.recordCloseCode(event.code);
      }
    };
    socket.onclose = event => {
      if (!this.isCurrentSocket(socket, generation)) return;
      if (event.code === SESSION_REPLACED_CLOSE_CODE) {
        this.stopReplacedSession();
        return;
      }
      this.handleSocketFailure(socket, generation, event.code);
    };
  }

  private handleSocketFailure(socket: WebSocket, generation: number, closeCode?: number): boolean {
    if (!this.sessionIntent) return false;
    const startedDrop = this.hasCompletedJoin && this.dropMonitor.begin(closeCode);
    this.isConnecting = false;
    this.clearRejoinDeadline();
    this.awaitingRejoin = false;
    this.detachCurrentSocket(socket, generation);
    this.scheduleReconnect();
    return startedDrop;
  }

  private retryPendingReconnect(): void {
    if (!this.sessionIntent || this.reconnectTimer === undefined) return;
    this.clearReconnectTimer();
    this.createSocket(true);
  }

  private scheduleConnectTimeout(socket: WebSocket, generation: number): void {
    this.clearConnectTimer();
    this.connectTimer = window.setTimeout(() => {
      this.connectTimer = undefined;
      if (socket.readyState === WebSocket.CONNECTING) this.handleSocketFailure(socket, generation);
    }, WebSocketService.CONNECT_TIMEOUT_MS);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer === undefined) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = undefined;
  }

  private stopWatchingForRecovery(): void {
    window.removeEventListener('online', this.onlineHandler);
    document.removeEventListener('visibilitychange', this.visibilityHandler);
    this.dropMonitor.end();
  }

  private scheduleReconnect(): void {
    if (!this.sessionIntent || this.reconnectTimer !== undefined) return;
    const attempt = this.reconnectAttempts();
    if (attempt >= this.maxReconnectAttempts) {
      this.emitTerminalIssue('room.failedToReconnect');
      return;
    }
    this.connectionStatus.set('reconnecting');
    const delay = WebSocketService.RECONNECT_DELAYS_MS[attempt];
    const timer = window.setTimeout(() => {
      if (this.reconnectTimer !== timer) return;
      this.reconnectTimer = undefined;
      if (!this.sessionIntent) return;
      this.reconnectAttempts.set(attempt + 1);
      this.createSocket(true);
    }, delay);
    this.reconnectTimer = timer;
  }

  private stopReplacedSession(): void {
    this.disconnect();
    this.emitTerminalIssue('room.openedInAnotherTab');
  }

  private emitTerminalIssue(issueKey: string): void {
    if (this.terminalIssueEmitted) return;
    this.terminalIssueEmitted = true;
    this.sessionIntent = false;
    this.hasCompletedJoin = false;
    this.awaitingRejoin = false;
    this.isConnecting = false;
    this.clearRejoinDeadline();
    this.clearConnectTimer();
    this.stopWatchingForRecovery();
    this.connectionStatus.set('disconnected');
    this.terminalIssueSubject.next(issueKey);
  }

  private flushMessageQueue(socket: WebSocket, generation: number): void {
    while (this.messageQueue.length > 0 && this.isCurrentSocket(socket, generation) && socket.readyState === WebSocket.OPEN) {
      const message = this.messageQueue[0];
      try {
        socket.send(JSON.stringify(message));
      } catch {
        return;
      }
      this.messageQueue.shift();
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === undefined) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private scheduleRejoinDeadline(socket: WebSocket, generation: number): void {
    this.clearRejoinDeadline();
    const timer = window.setTimeout(() => {
      if (this.rejoinDeadlineTimer !== timer) return;
      this.rejoinDeadlineTimer = undefined;
      if (!this.isCurrentSocket(socket, generation) || !this.awaitingRejoin) return;

      this.awaitingRejoin = false;
      this.detachCurrentSocket(socket, generation);
      this.scheduleReconnect();
    }, WebSocketService.REJOIN_DEADLINE_MS);
    this.rejoinDeadlineTimer = timer;
  }

  private clearRejoinDeadline(): void {
    if (this.rejoinDeadlineTimer === undefined) return;
    clearTimeout(this.rejoinDeadlineTimer);
    this.rejoinDeadlineTimer = undefined;
  }

  private detachCurrentSocket(socket: WebSocket, generation: number): void {
    if (!this.isCurrentSocket(socket, generation)) return;

    this.clearConnectTimer();
    this.ws = undefined;
    this.socketGeneration++;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      try {
        socket.close(ABANDONED_SOCKET_CLOSE_CODE, 'Rejoin acknowledgement timed out');
      } catch {
      }
    }
  }

  private isCurrentSocket(socket: WebSocket, generation: number): boolean {
    return this.sessionIntent && this.ws === socket && this.socketGeneration === generation;
  }

  private getSocketUrl(clientId: string): string {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = window.location.port === '4200' ? 'localhost:8080' : window.location.host;
    return `${protocol}//${host}/ws?clientId=${encodeURIComponent(clientId)}`;
  }

  private sendHeartbeat(): void {
    this.sendMessage({ type: 'heartbeat' });
  }
}
