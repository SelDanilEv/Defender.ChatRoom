import { Injectable } from '@angular/core';

export interface DropInfo {
  closeCode: number;
  downSeconds: number;
  wentOffline: boolean;
  wasHidden: boolean;
  timerGapSeconds: number;
  networkBefore: string;
  networkAfter: string;
}

interface Drop {
  closeCode: number;
  startedAt: number;
  lastTickAt: number;
  largestGapMs: number;
  wentOffline: boolean;
  wasHidden: boolean;
  networkBefore: string;
  timer: ReturnType<typeof setInterval>;
}

type NavigatorWithConnection = Navigator & { connection?: { type?: string } };

@Injectable({ providedIn: 'root' })
export class DropMonitorService {
  private static readonly TICK_MS = 1000;

  private drop?: Drop;
  private networkWhileConnected = this.currentNetwork();

  private readonly offlineHandler = (): void => {
    if (this.drop) this.drop.wentOffline = true;
  };
  private readonly visibilityHandler = (): void => this.observePage();

  noteConnected(): void {
    this.networkWhileConnected = this.currentNetwork();
  }

  begin(closeCode = 0): boolean {
    if (this.drop) return false;
    const now = Date.now();
    this.drop = {
      closeCode,
      startedAt: now,
      lastTickAt: now,
      largestGapMs: 0,
      wentOffline: false,
      wasHidden: false,
      networkBefore: this.networkWhileConnected,
      timer: setInterval(() => this.tick(), DropMonitorService.TICK_MS),
    };
    window.addEventListener('offline', this.offlineHandler);
    document.addEventListener('visibilitychange', this.visibilityHandler);
    this.observePage();
    return true;
  }

  recordCloseCode(closeCode: number): void {
    if (this.drop && this.drop.closeCode === 0) this.drop.closeCode = closeCode;
  }

  snapshot(): DropInfo {
    this.tick();
    const drop = this.drop;
    const network = this.currentNetwork();
    return {
      closeCode: drop?.closeCode ?? 0,
      downSeconds: drop ? this.toSeconds(Date.now() - drop.startedAt) : 0,
      wentOffline: drop?.wentOffline ?? false,
      wasHidden: drop?.wasHidden ?? false,
      timerGapSeconds: this.toSeconds(drop?.largestGapMs ?? 0),
      networkBefore: drop?.networkBefore ?? network,
      networkAfter: network,
    };
  }

  end(): void {
    if (!this.drop) return;
    clearInterval(this.drop.timer);
    this.drop = undefined;
    window.removeEventListener('offline', this.offlineHandler);
    document.removeEventListener('visibilitychange', this.visibilityHandler);
  }

  private tick(): void {
    if (!this.drop) return;
    const now = Date.now();
    this.drop.largestGapMs = Math.max(this.drop.largestGapMs, now - this.drop.lastTickAt);
    this.drop.lastTickAt = now;
    this.observePage();
  }

  private observePage(): void {
    if (!this.drop) return;
    this.drop.wentOffline ||= navigator.onLine === false;
    this.drop.wasHidden ||= document.visibilityState === 'hidden';
  }

  private currentNetwork(): string {
    return (navigator as NavigatorWithConnection).connection?.type ?? 'unknown';
  }

  private toSeconds(milliseconds: number): number {
    return Math.round(milliseconds / 1000);
  }
}
