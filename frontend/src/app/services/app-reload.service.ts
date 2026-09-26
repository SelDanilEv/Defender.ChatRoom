import { Injectable } from '@angular/core';

import { SIGNALING_PROTOCOL_VERSION } from '../models/signaling';

const RELOAD_MARKER_KEY = 'chatroom.reloadedForProtocol';

@Injectable({ providedIn: 'root' })
export class AppReloadService {
  reloadOnceForLatestVersion(): boolean {
    if (this.readReloadMarker() === String(SIGNALING_PROTOCOL_VERSION)) return false;

    this.writeReloadMarker(String(SIGNALING_PROTOCOL_VERSION));
    this.loadFreshApp();
    return true;
  }

  protected loadFreshApp(): void {
    window.location.assign('/');
  }

  private readReloadMarker(): string | null {
    try {
      return sessionStorage.getItem(RELOAD_MARKER_KEY);
    } catch {
      return null;
    }
  }

  private writeReloadMarker(value: string): void {
    try {
      sessionStorage.setItem(RELOAD_MARKER_KEY, value);
    } catch {
    }
  }
}
