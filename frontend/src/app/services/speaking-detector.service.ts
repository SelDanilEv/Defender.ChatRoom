import { Injectable, Signal, signal, WritableSignal } from '@angular/core';

const RMS_SPEAKING_THRESHOLD = 0.02;
const SPEAKING_HOLD_MS = 300;
const POLL_INTERVAL_MS = 100;
const ANALYSER_FFT_SIZE = 512;

interface AttachedAnalyser {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  buffer: Uint8Array<ArrayBuffer>;
  muted: boolean;
  lastAboveThresholdAt: number;
}

@Injectable({
  providedIn: 'root'
})
export class SpeakingDetectorService {
  private readonly attachments = new Map<string, AttachedAnalyser>();
  private readonly speakingSignals = new Map<string, WritableSignal<boolean>>();
  private ownedContext?: AudioContext;
  private externalContext?: AudioContext;
  private pollHandle?: ReturnType<typeof setInterval>;

  useAudioContext(context: AudioContext): void {
    this.externalContext = context;
  }

  attach(id: string, stream: MediaStream, muted: boolean): void {
    this.detach(id);

    const context = this.resolveAudioContext();
    if (!context) return;

    let source: MediaStreamAudioSourceNode | undefined;
    let analyser: AnalyserNode | undefined;
    try {
      source = context.createMediaStreamSource(stream);
      analyser = context.createAnalyser();
      analyser.fftSize = ANALYSER_FFT_SIZE;
      source.connect(analyser);
    } catch (error: unknown) {
      console.warn('SpeakingDetectorService: failed to attach analyser', error);
      this.disconnectNode(source);
      return;
    }

    this.attachments.set(id, {
      source,
      analyser,
      buffer: new Uint8Array(analyser.fftSize),
      muted,
      lastAboveThresholdAt: 0
    });
    this.getOrCreateSpeakingSignal(id).set(false);

    this.ensurePollingStarted();
  }

  setMuted(id: string, muted: boolean): void {
    const attachment = this.attachments.get(id);
    if (!attachment) return;

    attachment.muted = muted;
    if (muted) this.getOrCreateSpeakingSignal(id).set(false);
  }

  detach(id: string): void {
    const attachment = this.attachments.get(id);
    if (!attachment) return;

    this.disconnectNode(attachment.source);
    this.attachments.delete(id);
    this.getOrCreateSpeakingSignal(id).set(false);

    if (this.attachments.size === 0) this.stopPolling();
  }

  isSpeaking(id: string): Signal<boolean> {
    return this.getOrCreateSpeakingSignal(id).asReadonly();
  }

  dispose(): void {
    for (const id of [...this.attachments.keys()]) this.detach(id);
    this.stopPolling();
    this.closeOwnedContext();
  }

  private getOrCreateSpeakingSignal(id: string): WritableSignal<boolean> {
    const existing = this.speakingSignals.get(id);
    if (existing) return existing;

    const created = signal(false);
    this.speakingSignals.set(id, created);
    return created;
  }

  private resolveAudioContext(): AudioContext | undefined {
    if (this.externalContext && this.externalContext.state !== 'closed') return this.externalContext;
    if (this.ownedContext && this.ownedContext.state !== 'closed') return this.ownedContext;

    try {
      const AudioContextConstructor =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ownedContext = new AudioContextConstructor();
      if (this.ownedContext.state === 'suspended') {
        this.ownedContext.resume().catch((error: unknown) => {
          console.warn('SpeakingDetectorService: failed to resume audio context', error);
        });
      }
      return this.ownedContext;
    } catch (error: unknown) {
      console.warn('SpeakingDetectorService: failed to create audio context', error);
      return undefined;
    }
  }

  private ensurePollingStarted(): void {
    if (this.pollHandle) return;

    this.pollHandle = setInterval(() => this.pollAttachments(), POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (!this.pollHandle) return;

    clearInterval(this.pollHandle);
    this.pollHandle = undefined;
  }

  private pollAttachments(): void {
    const now = Date.now();
    for (const [id, attachment] of this.attachments) {
      const rms = this.readRms(attachment);
      if (rms >= RMS_SPEAKING_THRESHOLD) attachment.lastAboveThresholdAt = now;

      const withinHoldWindow = now - attachment.lastAboveThresholdAt <= SPEAKING_HOLD_MS;
      const shouldSpeak = !attachment.muted && withinHoldWindow;
      const speakingSignal = this.getOrCreateSpeakingSignal(id);
      if (speakingSignal() !== shouldSpeak) speakingSignal.set(shouldSpeak);
    }
  }

  private readRms(attachment: AttachedAnalyser): number {
    try {
      attachment.analyser.getByteTimeDomainData(attachment.buffer);
    } catch (error: unknown) {
      console.warn('SpeakingDetectorService: failed to read analyser data', error);
      return 0;
    }

    let sumSquares = 0;
    for (let i = 0; i < attachment.buffer.length; i++) {
      const normalized = (attachment.buffer[i] - 128) / 128;
      sumSquares += normalized * normalized;
    }
    return Math.sqrt(sumSquares / attachment.buffer.length);
  }

  private disconnectNode(node?: { disconnect: () => void }): void {
    if (!node) return;

    try {
      node.disconnect();
    } catch (error: unknown) {
      console.warn('SpeakingDetectorService: failed to disconnect node', error);
    }
  }

  private closeOwnedContext(): void {
    const context = this.ownedContext;
    this.ownedContext = undefined;
    if (!context || context.state === 'closed') return;

    try {
      void context.close().catch((error: unknown) => {
        console.warn('SpeakingDetectorService: failed to close audio context', error);
      });
    } catch (error: unknown) {
      console.warn('SpeakingDetectorService: failed to close audio context', error);
    }
  }
}
