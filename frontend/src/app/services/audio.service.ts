import { Injectable, signal } from '@angular/core';
import { Subject } from 'rxjs';

import { SELF_PARTICIPANT_ID } from '../models/signaling';
import { PeerConnectionService } from './peer-connection.service';
import { SpeakingDetectorService } from './speaking-detector.service';
import { logMicEvent } from './mic-diagnostics';

interface ProcessedTrackSetup {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  outboundStream: MediaStream;
  processedTrack: MediaStreamTrack;
  stateChangeHandler: () => void;
}

export interface MicrophoneTrackEndedEvent {
  track: MediaStreamTrack;
  recoverable: boolean;
}

@Injectable({
  providedIn: 'root'
})
export class AudioService {
  private localStream?: MediaStream;
  private localAudioTrack?: MediaStreamTrack;
  private rawCaptureTrack?: MediaStreamTrack;
  private audioContext?: AudioContext;
  private gainNode?: GainNode;
  private mediaStreamSource?: MediaStreamAudioSourceNode;
  private stateChangeHandler?: () => void;
  private rawTrackEndedHandler?: () => void;
  private rawTrackMuteHandler?: () => void;
  private rawTrackUnmuteHandler?: () => void;
  private previousOutboundTrackForCapture?: MediaStreamTrack;
  private recoveryOutboundStream?: MediaStream;
  private requestGeneration = 0;

  private readonly microphoneGranted = signal(false);
  private readonly requestingAccess = signal(false);
  private readonly errorMessage = signal<string>('');
  private readonly volume = signal(100);
  private readonly micLevel = signal(100);
  private readonly micGainAvailable = signal(false);
  private readonly isMuted = signal(false);
  private readonly microphoneSuspended = signal(false);
  private readonly microphoneTrackEndedSubject = new Subject<MicrophoneTrackEndedEvent>();

  readonly microphoneGranted$ = this.microphoneGranted.asReadonly();
  readonly requestingAccess$ = this.requestingAccess.asReadonly();
  readonly errorMessage$ = this.errorMessage.asReadonly();
  readonly volume$ = this.volume.asReadonly();
  readonly micLevel$ = this.micLevel.asReadonly();
  readonly micGainAvailable$ = this.micGainAvailable.asReadonly();
  readonly isMuted$ = this.isMuted.asReadonly();
  readonly microphoneSuspended$ = this.microphoneSuspended.asReadonly();
  readonly microphoneTrackEnded$ = this.microphoneTrackEndedSubject.asObservable();

  constructor(
    private readonly peerConnections: PeerConnectionService,
    private readonly speakingDetector: SpeakingDetectorService
  ) {}

  async requestMicrophoneAccess(): Promise<boolean> {
    if (this.microphoneGranted()) return true;
    if (this.requestingAccess()) return false;

    const generation = ++this.requestGeneration;
    const mutedBeforeCapture = this.isMuted();
    const previousOutboundTrack = this.previousOutboundTrackForCapture;
    const recoveryOutboundStream = this.recoveryOutboundStream;
    this.requestingAccess.set(true);
    this.errorMessage.set('');

    let stream: MediaStream | undefined;
    let rawTrack: MediaStreamTrack | undefined;
    let context: AudioContext | undefined;
    let source: MediaStreamAudioSourceNode | undefined;
    let gain: GainNode | undefined;
    let outboundStream: MediaStream | undefined;
    let processedTrack: MediaStreamTrack | undefined;
    let stateChangeHandler: (() => void) | undefined;
    let directCapture = false;

    try {
      stream = await this.captureMicrophone();
      if (!this.isCurrentRequest(generation)) {
        this.stopTracks(stream);
        return false;
      }

      rawTrack = stream.getAudioTracks()[0];
      if (!rawTrack || rawTrack.readyState !== 'live') throw new Error('No audio tracks available');

      directCapture = this.shouldCaptureMicrophoneDirectly();
      if (directCapture) {
        outboundStream = stream;
        processedTrack = rawTrack;
      } else {
        const processedTrackSetup = this.createProcessedTrack(stream, generation);
        ({ context, source, gain, outboundStream, processedTrack, stateChangeHandler } = processedTrackSetup instanceof Promise
          ? await processedTrackSetup
          : processedTrackSetup);
      }
      if (!processedTrack || !outboundStream || !this.isCurrentRequest(generation)) {
        this.stopTrack(rawTrack);
        this.releaseGraph(context, source, gain, stateChangeHandler);
        return false;
      }

      this.localStream = recoveryOutboundStream ?? outboundStream;
      this.localAudioTrack = processedTrack;
      this.rawCaptureTrack = rawTrack;
      this.audioContext = context;
      this.mediaStreamSource = source;
      this.gainNode = gain;
      this.stateChangeHandler = stateChangeHandler;
      this.micGainAvailable.set(!directCapture && !!gain);
      processedTrack.enabled = !mutedBeforeCapture;
      const capturedRawTrack = rawTrack;
      const rawTrackEndedHandler = () => this.handleRawCaptureTrackEnded(capturedRawTrack);
      capturedRawTrack.onended = rawTrackEndedHandler;
      this.rawTrackEndedHandler = rawTrackEndedHandler;
      this.attachRawTrackSuspensionHandlers(capturedRawTrack);

      await this.peerConnections.replaceLocalTrack(previousOutboundTrack ?? rawTrack, processedTrack);
      if (!this.isCurrentRequest(generation)) {
        this.stopTrack(rawTrack);
        return false;
      }

      if (recoveryOutboundStream && previousOutboundTrack && previousOutboundTrack !== processedTrack) {
        recoveryOutboundStream.addTrack(processedTrack);
        recoveryOutboundStream.removeTrack(previousOutboundTrack);
        this.localStream = recoveryOutboundStream;
      }
      this.previousOutboundTrackForCapture = undefined;
      this.recoveryOutboundStream = undefined;
      this.attachSpeakingDetector();
      this.microphoneGranted.set(true);
      return true;
    } catch (error: unknown) {
      if (this.isCurrentRequest(generation)) {
        this.stopTrack(rawTrack);
        this.releaseCurrentResources();
        this.isMuted.set(mutedBeforeCapture);
        this.errorMessage.set(this.getMicrophoneErrorKey(error));
      } else {
        this.stopTrack(rawTrack);
        this.releaseGraph(context, source, gain, stateChangeHandler);
      }
      return false;
    } finally {
      if (this.isCurrentRequest(generation)) this.requestingAccess.set(false);
    }
  }

  getLocalStream(): MediaStream | undefined {
    return this.localStream;
  }

  getLocalAudioTrack(): MediaStreamTrack | undefined {
    return this.localAudioTrack;
  }

  isRawCaptureTrack(track: MediaStreamTrack): boolean {
    return this.rawCaptureTrack === track;
  }

  getAudioContextState(): string | null {
    return this.audioContext?.state ?? null;
  }

  getAudioContext(): AudioContext | undefined {
    return this.audioContext;
  }

  toggleMute(): void {
    if (this.localAudioTrack?.readyState === 'live') {
      this.isMuted.update(muted => !muted);
      this.localAudioTrack.enabled = !this.isMuted();
      this.speakingDetector.setMuted(SELF_PARTICIPANT_ID, this.isMuted());
    }
  }

  getIsMuted(): boolean {
    return this.isMuted();
  }

  setVolume(volume: number): void {
    this.volume.set(volume);
  }

  getVolume(): number {
    return this.volume();
  }

  setMicLevel(level: number): void {
    this.micLevel.set(level);
    this.updateMicGain();
  }

  getMicLevel(): number {
    return this.micLevel();
  }

  updateVolumeForParticipants(participants: Array<{ audioElement?: HTMLAudioElement }>): void {
    const volumeLevel = Math.min(this.volume() / 100, 1);
    participants.forEach(participant => {
      if (participant.audioElement) participant.audioElement.volume = volumeLevel;
    });
  }

  cleanup(): void {
    this.requestGeneration++;
    this.previousOutboundTrackForCapture = undefined;
    this.recoveryOutboundStream = undefined;
    this.releaseCurrentResources();
  }

  async resumeAudioContext(): Promise<void> {
    const context = this.audioContext;
    if (!context || context.state !== 'suspended') return;

    try {
      await context.resume();
      if ((context.state as AudioContextState) !== 'running') throw new Error('Audio context did not resume');
    } catch {
      if (this.audioContext !== context) return;
      const mutedBeforeRelease = this.isMuted();
      this.previousOutboundTrackForCapture = this.localAudioTrack;
      this.recoveryOutboundStream = this.localStream;
      this.requestGeneration++;
      this.releaseCurrentResources();
      this.isMuted.set(mutedBeforeRelease);
      this.errorMessage.set('room.micUserInteraction');
    }
  }

  private async captureMicrophone(): Promise<MediaStream> {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
    } catch {
      return navigator.mediaDevices.getUserMedia({ audio: true });
    }
  }

  private createProcessedTrack(
    stream: MediaStream,
    generation: number
  ): ProcessedTrackSetup | Promise<ProcessedTrackSetup> {
    const AudioContextConstructor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const context = new AudioContextConstructor();
    if (context.state === 'suspended') {
      return context.resume()
        .then(() => {
          if (context.state !== 'running') throw new Error('Audio context is not running');
          return this.buildProcessedTrack(context, stream, generation);
        })
        .catch((error: unknown) => {
          this.releaseGraph(context);
          throw error;
        });
    }

    if (context.state !== 'running') {
      this.releaseGraph(context);
      throw new Error('Audio context is not running');
    }
    return this.buildProcessedTrack(context, stream, generation);
  }

  private buildProcessedTrack(
    context: AudioContext,
    stream: MediaStream,
    generation: number
  ): ProcessedTrackSetup {
    let source: MediaStreamAudioSourceNode | undefined;
    let gain: GainNode | undefined;
    try {
      source = context.createMediaStreamSource(stream);
      gain = context.createGain();
      const destination = context.createMediaStreamDestination();
      source.connect(gain);
      gain.connect(destination);
      this.setGainValue(gain);

      const processedTrack = destination.stream.getAudioTracks()[0];
      if (!processedTrack) throw new Error('No processed audio track available');

      const stateChangeHandler = () => {
        if (!this.isCurrentRequest(generation) && this.audioContext !== context) return;
        if (context.state === 'suspended') void this.resumeAudioContext();
      };
      context.addEventListener('statechange', stateChangeHandler);

      return { context, source, gain, outboundStream: destination.stream, processedTrack, stateChangeHandler };
    } catch (error: unknown) {
      this.releaseGraph(context, source, gain);
      throw error;
    }
  }

  private attachRawTrackSuspensionHandlers(rawTrack: MediaStreamTrack): void {
    const muteHandler = () => {
      logMicEvent('raw track mute');
      if (this.rawCaptureTrack === rawTrack) this.microphoneSuspended.set(true);
    };
    const unmuteHandler = () => {
      logMicEvent('raw track unmute');
      if (this.rawCaptureTrack === rawTrack) this.microphoneSuspended.set(false);
    };
    rawTrack.onmute = muteHandler;
    rawTrack.onunmute = unmuteHandler;
    this.rawTrackMuteHandler = muteHandler;
    this.rawTrackUnmuteHandler = unmuteHandler;
  }

  private handleRawCaptureTrackEnded(rawTrack: MediaStreamTrack): void {
    logMicEvent('raw track ended');
    if (this.rawCaptureTrack !== rawTrack) return;

    const recoverable = this.localAudioTrack === rawTrack && this.shouldCaptureMicrophoneDirectly();
    const mutedBeforeRelease = this.isMuted();
    if (recoverable) {
      this.previousOutboundTrackForCapture = this.localAudioTrack;
      this.recoveryOutboundStream = this.localStream;
    }
    this.requestGeneration++;
    this.releaseCurrentResources();
    this.isMuted.set(mutedBeforeRelease);
    this.microphoneTrackEndedSubject.next({ track: rawTrack, recoverable });
  }

  private releaseCurrentResources(): void {
    const rawTrack = this.rawCaptureTrack;
    const processedTrack = this.localAudioTrack;
    const context = this.audioContext;
    const source = this.mediaStreamSource;
    const gain = this.gainNode;
    const stateChangeHandler = this.stateChangeHandler;

    if (rawTrack || processedTrack) {
      try {
        this.speakingDetector.detach(SELF_PARTICIPANT_ID);
      } catch {
      }
    }

    if (rawTrack && rawTrack.onended === this.rawTrackEndedHandler) rawTrack.onended = null;
    if (rawTrack && rawTrack.onmute === this.rawTrackMuteHandler) rawTrack.onmute = null;
    if (rawTrack && rawTrack.onunmute === this.rawTrackUnmuteHandler) rawTrack.onunmute = null;
    if (processedTrack) processedTrack.onended = null;

    this.localStream = undefined;
    this.localAudioTrack = undefined;
    this.rawCaptureTrack = undefined;
    this.audioContext = undefined;
    this.mediaStreamSource = undefined;
    this.gainNode = undefined;
    this.stateChangeHandler = undefined;
    this.rawTrackEndedHandler = undefined;
    this.rawTrackMuteHandler = undefined;
    this.rawTrackUnmuteHandler = undefined;
    this.microphoneSuspended.set(false);
    this.microphoneGranted.set(false);
    this.micGainAvailable.set(false);
    this.requestingAccess.set(false);
    this.isMuted.set(false);

    this.stopTrack(rawTrack);
    if (processedTrack !== rawTrack) this.stopTrack(processedTrack);
    this.releaseGraph(context, source, gain, stateChangeHandler);
  }

  private releaseGraph(
    context?: AudioContext,
    source?: MediaStreamAudioSourceNode,
    gain?: GainNode,
    stateChangeHandler?: () => void
  ): void {
    if (stateChangeHandler) context?.removeEventListener('statechange', stateChangeHandler);
    try {
      gain?.disconnect();
    } catch {
    }
    try {
      source?.disconnect();
    } catch {
    }
    if (context && context.state !== 'closed') void context.close().catch(() => {});
  }

  private updateMicGain(): void {
    if (this.gainNode) this.setGainValue(this.gainNode);
  }

  private shouldCaptureMicrophoneDirectly(): boolean {
    const userAgent = navigator.userAgent;
    const isAppleMobile = /iPhone|iPad|iPod/i.test(userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    return isAppleMobile || /Android/i.test(userAgent);
  }

  private attachSpeakingDetector(): void {
    try {
      if (this.audioContext) this.speakingDetector.useAudioContext(this.audioContext);
      if (this.localStream) this.speakingDetector.attach(SELF_PARTICIPANT_ID, this.localStream, this.getIsMuted());
    } catch {
    }
  }

  private setGainValue(gain: GainNode): void {
    gain.gain.value = Math.max(0, Math.min(1, this.micLevel() / 100));
  }

  private isCurrentRequest(generation: number): boolean {
    return this.requestGeneration === generation;
  }

  private stopTracks(stream: MediaStream): void {
    stream.getTracks().forEach(track => this.stopTrack(track));
  }

  private stopTrack(track?: MediaStreamTrack): void {
    const activeTrack = track;
    if (activeTrack && activeTrack.readyState !== 'ended') {
      try {
        activeTrack.stop();
      } catch {
      }
    }
  }

  private getMicrophoneErrorKey(error: unknown): string {
    const name = error instanceof Error ? error.name : '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'room.micPermissionDenied';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'room.noMicFound';
    if (name === 'NotReadableError' || name === 'TrackStartError') return 'room.micInUse';
    return 'room.micUserInteraction';
  }
}
