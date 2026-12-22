import { Injectable, signal } from '@angular/core';

import { SpeakingDetectorService } from './speaking-detector.service';

export interface Participant {
  id: string;
  name: string;
  muted: boolean;
  audioElement?: HTMLAudioElement;
  peerConnection?: RTCPeerConnection;
}

interface PendingIceCandidate {
  candidate: string;
  retries: number;
}

type IdentifiedDescription = RTCSessionDescriptionInit & { offerId?: string };

interface PeerConfig {
  remoteName: string;
  muted: boolean;
  shouldOffer: boolean;
  localStream: MediaStream;
  volume: number;
  sendMessage: (msg: any) => void;
}

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

function getIceServers(): RTCIceServer[] {
  const custom = (window as unknown as { __TURN_CONFIG__?: RTCIceServer[] }).__TURN_CONFIG__;
  if (custom?.length) {
    return [...DEFAULT_ICE_SERVERS, ...custom];
  }
  return DEFAULT_ICE_SERVERS;
}

@Injectable({
  providedIn: 'root'
})
export class PeerConnectionService {
  private static readonly DISCONNECTED_GRACE_MS = 5000;
  private static readonly RECOVERY_DELAYS_MS = [1000, 2000];
  private static readonly MAX_RECOVERY_ATTEMPTS = 2;
  private static readonly MAX_ICE_RETRIES = 3;
  private static readonly ICE_RETRY_DELAY_MS = 1000;
  private static readonly MAX_PENDING_ICE_CANDIDATES = 64;

  private readonly participants = signal<Participant[]>([]);
  private readonly pendingCreates = new Set<string>();
  private readonly pendingOffers = new Map<string, string>();
  private readonly pendingAnswers = new Map<string, string>();
  private readonly currentOfferIds = new Map<string, string>();
  private readonly processingOffers = new Set<string>();
  private readonly processingAnswers = new Set<string>();
  private readonly iceQueues = new Map<string, PendingIceCandidate[]>();
  private readonly iceDrainGates = new Map<string, Promise<void>>();
  private readonly iceRetryTimers = new Map<string, number>();
  private readonly peerGenerations = new Map<string, number>();
  private readonly peerConfigs = new Map<string, PeerConfig>();
  private readonly disconnectedTimers = new Map<string, number>();
  private readonly recoveryTimers = new Map<string, number>();
  private readonly recoveryAttempts = new Map<string, number>();
  private readonly recoveryInFlight = new Map<string, number>();

  readonly participants$ = this.participants.asReadonly();

  constructor(private readonly speakingDetector: SpeakingDetectorService) {}

  async createPeerConnection(
    remoteId: string,
    remoteName: string,
    muted: boolean,
    shouldOffer: boolean,
    localStream: MediaStream,
    volume: number,
    sendMessage: (msg: any) => void
  ): Promise<void> {
    if (this.pendingCreates.has(remoteId)) return;

    const existing = this.participants().find(p => p.id === remoteId);
    if (existing?.peerConnection) {
      const state = existing.peerConnection.connectionState;
      if (state === 'connected' || state === 'connecting') return;
      this.removeParticipant(remoteId);
    }

    this.pendingCreates.add(remoteId);
    try {
      const tracks = localStream.getAudioTracks().filter(t => t.readyState === 'live');
      if (tracks.length === 0) {
        return;
      }

      const generation = this.nextGeneration(remoteId);
      this.peerConfigs.set(remoteId, {
        remoteName,
        muted,
        shouldOffer,
        localStream,
        volume,
        sendMessage,
      });

      const pc = new RTCPeerConnection({ iceServers: getIceServers(), bundlePolicy: 'max-bundle' });

      tracks.forEach(track => {
        try {
          pc.addTrack(track, localStream);
        } catch {
        }
      });

      const participant: Participant = { id: remoteId, name: remoteName, muted };
      participant.peerConnection = pc;

      pc.ontrack = (ev) => {
        if (!ev.streams?.[0]) return;
        if (!this.isCurrentPeer(remoteId, pc, generation)) return;
        const p = this.participants().find(x => x.id === remoteId);
        if (!p) return;

        const stream = ev.streams[0];
        const activeTrack = stream.getAudioTracks().find(t => t.readyState === 'live');
        if (!activeTrack) return;

        this.disposeAudioElement(p.audioElement);

        const audio = document.createElement('audio');
        audio.autoplay = true;
        audio.setAttribute('playsinline', '');
        audio.srcObject = stream;
        audio.volume = Math.min(volume / 100, 1);
        p.audioElement = audio;
        document.body.appendChild(audio);
        audio.play().catch(() => {});

        this.speakingDetector.attach(remoteId, stream, p.muted);
      };

      pc.onicecandidate = (ev) => {
        if (ev.candidate && this.isCurrentPeer(remoteId, pc, generation)) {
          sendMessage({ type: 'ice', toId: remoteId, candidate: JSON.stringify(ev.candidate) });
        }
      };

      pc.onconnectionstatechange = () => {
        if (!this.isCurrentPeer(remoteId, pc, generation)) return;
        this.handlePeerState(remoteId, pc, generation, pc.connectionState);
      };

      pc.oniceconnectionstatechange = () => {
        if (!this.isCurrentPeer(remoteId, pc, generation)) return;
        this.handlePeerState(remoteId, pc, generation, pc.iceConnectionState);
      };

      this.participants.update(list => [...list, participant]);
      this.iceQueues.set(remoteId, this.iceQueues.get(remoteId) ?? []);

      if (shouldOffer) {
        const offer = await pc.createOffer();
        if (!this.isCurrentPeer(remoteId, pc, generation)) return;
        await pc.setLocalDescription(offer);
        if (!this.isCurrentPeer(remoteId, pc, generation)) return;
        sendMessage({ type: 'offer', toId: remoteId, sdp: this.serializeNewOffer(remoteId, offer) });
      }

      await this.drainIceQueue(remoteId, generation);
    } finally {
      this.pendingCreates.delete(remoteId);
    }
  }

  async handleOffer(fromId: string, sdp: string, sendMessage: (msg: any) => void): Promise<void> {
    if (this.processingOffers.has(fromId)) {
      this.pendingOffers.set(fromId, sdp);
      return;
    }

    let participant = this.participants().find(p => p.id === fromId);
    if (!participant?.peerConnection) {
      this.pendingOffers.set(fromId, sdp);
      return;
    }

    const pc = participant.peerConnection;
    const generation = this.peerGenerations.get(fromId) ?? 0;
    if (pc.signalingState !== 'stable' && pc.signalingState !== 'have-local-offer') {
      this.pendingOffers.set(fromId, sdp);
      setTimeout(() => {
        if (!this.isCurrentPeer(fromId, pc, generation)) return;
        const pending = this.pendingOffers.get(fromId);
        if (pending) {
          this.pendingOffers.delete(fromId);
          this.handleOffer(fromId, pending, sendMessage);
        }
      }, 100);
      return;
    }

    this.processingOffers.add(fromId);
    try {
      const offer = JSON.parse(sdp) as IdentifiedDescription;
      if (offer.type !== 'offer') return;

      await pc.setRemoteDescription(offer);
      if (!this.isCurrentPeer(fromId, pc, generation)) return;
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      if (!this.isCurrentPeer(fromId, pc, generation)) return;
      sendMessage({ type: 'answer', toId: fromId, sdp: this.serializeDescription(answer, offer.offerId) });
      await this.drainIceQueue(fromId, generation);
    } catch {
      if (!this.isCurrentPeer(fromId, pc, generation)) return;
      this.pendingOffers.set(fromId, sdp);
      setTimeout(() => {
        if (!this.isCurrentPeer(fromId, pc, generation)) return;
        const pending = this.pendingOffers.get(fromId);
        if (pending) {
          this.pendingOffers.delete(fromId);
          this.handleOffer(fromId, pending, sendMessage);
        }
      }, 200);
    } finally {
      if (!this.isCurrentPeer(fromId, pc, generation)) return;
      this.processingOffers.delete(fromId);
      const next = this.pendingOffers.get(fromId);
      if (next) {
        this.pendingOffers.delete(fromId);
        setTimeout(() => {
          if (this.isCurrentPeer(fromId, pc, generation)) {
            void this.handleOffer(fromId, next, sendMessage);
          }
        }, 50);
      }
    }
  }

  async handleAnswer(fromId: string, sdp: string): Promise<void> {
    if (this.isAnswerToEarlierOffer(fromId, sdp)) return;

    if (this.processingAnswers.has(fromId)) {
      this.pendingAnswers.set(fromId, sdp);
      return;
    }

    const participant = this.participants().find(p => p.id === fromId);
    if (!participant?.peerConnection) {
      this.pendingAnswers.set(fromId, sdp);
      return;
    }

    const pc = participant.peerConnection;
    const generation = this.peerGenerations.get(fromId) ?? 0;
    if (pc.signalingState !== 'have-local-offer') {
      this.pendingAnswers.set(fromId, sdp);
      setTimeout(() => {
        if (!this.isCurrentPeer(fromId, pc, generation)) return;
        const pending = this.pendingAnswers.get(fromId);
        if (pending) {
          this.pendingAnswers.delete(fromId);
          this.handleAnswer(fromId, pending);
        }
      }, 50);
      return;
    }

    this.processingAnswers.add(fromId);
    try {
      const answer = JSON.parse(sdp) as RTCSessionDescriptionInit;
      if (answer.type !== 'answer') return;
      await pc.setRemoteDescription(answer);
      if (this.isCurrentPeer(fromId, pc, generation)) {
        await this.drainIceQueue(fromId, generation);
      }
    } finally {
      if (!this.isCurrentPeer(fromId, pc, generation)) return;
      this.processingAnswers.delete(fromId);
      const next = this.pendingAnswers.get(fromId);
      if (next) {
        this.pendingAnswers.delete(fromId);
        setTimeout(() => {
          if (this.isCurrentPeer(fromId, pc, generation)) {
            void this.handleAnswer(fromId, next);
          }
        }, 50);
      }
    }
  }

  async handleIce(fromId: string, candidate: string): Promise<void> {
    if (!this.isValidIceCandidate(candidate)) return;

    const participant = this.participants().find(p => p.id === fromId);
    if (!participant?.peerConnection) {
      this.enqueueIceCandidate(fromId, candidate);
      return;
    }

    const pc = participant.peerConnection;
    if (pc.signalingState === 'closed' || pc.connectionState === 'closed') return;

    const generation = this.peerGenerations.get(fromId) ?? 0;
    this.enqueueIceCandidate(fromId, candidate);
    if (pc.remoteDescription) {
      await this.drainIceQueue(fromId, generation);
    }
  }

  private enqueueIceCandidate(remoteId: string, candidate: string): void {
    const queue = this.iceQueues.get(remoteId) ?? [];
    if (queue.length >= PeerConnectionService.MAX_PENDING_ICE_CANDIDATES) return;
    queue.push({ candidate, retries: 0 });
    this.iceQueues.set(remoteId, queue);
  }

  private isValidIceCandidate(candidate: string): boolean {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      return false;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;

    const candidateInit = parsed as Record<string, unknown>;
    const candidateValue = candidateInit['candidate'];
    if (typeof candidateValue !== 'string') return false;
    if (candidateValue.length > 0 && candidateValue.trim().length === 0) return false;

    const sdpMid = candidateInit['sdpMid'];
    if (sdpMid !== undefined && sdpMid !== null && typeof sdpMid !== 'string') return false;

    const sdpMLineIndex = candidateInit['sdpMLineIndex'];
    if (
      sdpMLineIndex !== undefined
      && sdpMLineIndex !== null
      && (typeof sdpMLineIndex !== 'number' || !Number.isInteger(sdpMLineIndex) || sdpMLineIndex < 0)
    ) return false;

    const usernameFragment = candidateInit['usernameFragment'];
    if (
      usernameFragment !== undefined
      && usernameFragment !== null
      && typeof usernameFragment !== 'string'
    ) return false;

    return true;
  }

  private async drainIceQueue(remoteId: string, generation: number): Promise<void> {
    const activeDrain = this.iceDrainGates.get(remoteId);
    if (activeDrain) {
      await activeDrain;
      return;
    }

    const drain = this.drainIceQueueInternal(remoteId, generation);
    this.iceDrainGates.set(remoteId, drain);
    try {
      await drain;
    } finally {
      if (this.iceDrainGates.get(remoteId) === drain) {
        this.iceDrainGates.delete(remoteId);
      }
    }
  }

  private async drainIceQueueInternal(remoteId: string, generation: number): Promise<void> {
    const participant = this.participants().find(p => p.id === remoteId);
    if (!participant?.peerConnection || !this.isCurrentPeer(remoteId, participant.peerConnection, generation)) return;
    if (!participant.peerConnection.remoteDescription) return;

    const queue = this.iceQueues.get(remoteId);
    if (!queue?.length) return;

    while (queue.length > 0) {
      if (!this.isCurrentPeer(remoteId, participant.peerConnection, generation)) return;

      const pending = queue[0];
      if (pending.retries >= PeerConnectionService.MAX_ICE_RETRIES) {
        this.requestRecovery(remoteId);
        return;
      }

      const parsed = this.parseIceCandidate(pending.candidate);
      if (!parsed) {
        queue.shift();
        continue;
      }

      try {
        await participant.peerConnection.addIceCandidate(parsed);
      } catch {
        pending.retries++;
        if (pending.retries >= PeerConnectionService.MAX_ICE_RETRIES) {
          this.requestRecovery(remoteId);
        } else {
          this.scheduleIceRetry(remoteId, generation);
        }
        return;
      }

      if (!this.isCurrentPeer(remoteId, participant.peerConnection, generation)) return;
      if (this.iceQueues.get(remoteId) !== queue) return;
      queue.shift();
    }

    if (this.iceQueues.get(remoteId) === queue) {
      this.iceQueues.delete(remoteId);
      this.clearIceRetryTimer(remoteId);
    }
  }

  private parseIceCandidate(candidate: string): RTCIceCandidateInit | undefined {
    if (!this.isValidIceCandidate(candidate)) return undefined;
    return JSON.parse(candidate) as RTCIceCandidateInit;
  }

  private scheduleIceRetry(remoteId: string, generation: number): void {
    if (this.iceRetryTimers.has(remoteId)) return;

    const timer = window.setTimeout(() => {
      if (this.iceRetryTimers.get(remoteId) !== timer) return;
      this.iceRetryTimers.delete(remoteId);
      void this.drainIceQueue(remoteId, generation);
    }, PeerConnectionService.ICE_RETRY_DELAY_MS);

    this.iceRetryTimers.set(remoteId, timer);
  }

  private clearIceRetryTimer(remoteId: string): void {
    const timer = this.iceRetryTimers.get(remoteId);
    if (timer !== undefined) clearTimeout(timer);
    this.iceRetryTimers.delete(remoteId);
  }

  requestRecovery(remoteId: string): void {
    const participant = this.participants().find(p => p.id === remoteId);
    const config = this.peerConfigs.get(remoteId);
    if (!participant?.peerConnection || !config || participant.peerConnection.connectionState === 'closed') {
      this.removeParticipant(remoteId);
      return;
    }

    if (this.recoveryTimers.has(remoteId) || this.recoveryInFlight.has(remoteId)) return;

    const attempts = this.recoveryAttempts.get(remoteId) ?? 0;
    if (attempts >= PeerConnectionService.MAX_RECOVERY_ATTEMPTS) {
      this.removeParticipant(remoteId);
      return;
    }

    const peerConnection = participant.peerConnection;
    const generation = this.peerGenerations.get(remoteId) ?? 0;
    const timer = window.setTimeout(() => {
      if (this.recoveryTimers.get(remoteId) !== timer) return;
      this.recoveryTimers.delete(remoteId);
      if (!this.isCurrentPeer(remoteId, peerConnection, generation)) return;

      this.recoveryInFlight.set(remoteId, generation);
      void this.rebuildPeer(remoteId, peerConnection, generation, config);
    }, PeerConnectionService.RECOVERY_DELAYS_MS[attempts]);

    this.recoveryAttempts.set(remoteId, attempts + 1);
    this.recoveryTimers.set(remoteId, timer);
  }

  private async rebuildPeer(
    remoteId: string,
    peerConnection: RTCPeerConnection,
    generation: number,
    config: PeerConfig
  ): Promise<void> {
    let replacementPeer: RTCPeerConnection | undefined;
    let replacementGeneration = 0;
    try {
      if (!this.isCurrentPeer(remoteId, peerConnection, generation)) return;
      if (peerConnection.connectionState === 'connected' || peerConnection.iceConnectionState === 'connected') {
        this.recoveryAttempts.delete(remoteId);
        return;
      }

      if (this.canRestartIce(peerConnection)) {
        const restarted = await this.restartPeerIce(remoteId, peerConnection, generation, config);
        if (restarted) return;
      }

      this.removePeerForRecovery(remoteId, peerConnection, generation);
      const create = this.createPeerConnection(
        remoteId,
        config.remoteName,
        config.muted,
        true,
        config.localStream,
        config.volume,
        config.sendMessage
      );
      const replacement = this.participants().find(p => p.id === remoteId)?.peerConnection;
      if (replacement) {
        replacementPeer = replacement;
        replacementGeneration = this.peerGenerations.get(remoteId) ?? 0;
      }
      await create;

      if (
        !this.participants().some(p => p.id === remoteId) &&
        this.recoveryInFlight.get(remoteId) === generation
      ) {
        this.removeParticipant(remoteId);
      }
    } catch {
      if (
        replacementPeer &&
        this.isCurrentPeer(remoteId, replacementPeer, replacementGeneration)
      ) {
        this.removeParticipant(remoteId);
      } else if (this.isCurrentPeer(remoteId, peerConnection, generation)) {
        this.removeParticipant(remoteId);
      }
    } finally {
      if (this.recoveryInFlight.get(remoteId) === generation) {
        this.recoveryInFlight.delete(remoteId);
        this.retryFailedCurrentPeer(remoteId);
      }
    }
  }

  private canRestartIce(peerConnection: RTCPeerConnection): boolean {
    return (
      peerConnection.connectionState !== 'failed' &&
      peerConnection.connectionState !== 'closed' &&
      peerConnection.iceConnectionState !== 'failed' &&
      peerConnection.iceConnectionState !== 'closed' &&
      peerConnection.signalingState !== 'closed'
    );
  }

  private async restartPeerIce(
    remoteId: string,
    peerConnection: RTCPeerConnection,
    generation: number,
    config: PeerConfig
  ): Promise<boolean> {
    try {
      peerConnection.restartIce();
      const offer = await peerConnection.createOffer({ iceRestart: true });
      if (!this.isCurrentPeer(remoteId, peerConnection, generation)) return true;
      await peerConnection.setLocalDescription(offer);
      if (!this.isCurrentPeer(remoteId, peerConnection, generation)) return true;
      config.sendMessage({ type: 'offer', toId: remoteId, sdp: this.serializeNewOffer(remoteId, offer) });
      return true;
    } catch {
      return false;
    }
  }

  private retryFailedCurrentPeer(remoteId: string): void {
    const participant = this.participants().find(p => p.id === remoteId);
    if (!participant?.peerConnection) return;

    if (
      participant.peerConnection.connectionState === 'failed' ||
      participant.peerConnection.iceConnectionState === 'failed'
    ) {
      this.requestRecovery(remoteId);
    }
  }

  private removePeerForRecovery(remoteId: string, peerConnection: RTCPeerConnection, generation: number): void {
    if (!this.isCurrentPeer(remoteId, peerConnection, generation)) return;

    const participant = this.participants().find(p => p.id === remoteId);
    this.disposeAudioElement(participant?.audioElement);
    this.speakingDetector.detach(remoteId);
    this.participants.update(list => list.filter(p => p.id !== remoteId));
    peerConnection.close();
  }

  private handlePeerState(
    remoteId: string,
    peerConnection: RTCPeerConnection,
    generation: number,
    state: RTCPeerConnectionState | RTCIceConnectionState
  ): void {
    if (!this.isCurrentPeer(remoteId, peerConnection, generation)) return;

    if (state === 'connected' || state === 'completed') {
      this.clearDisconnectedTimer(remoteId);
      this.clearRecoveryTimer(remoteId);
      this.recoveryAttempts.delete(remoteId);
      return;
    }

    if (state === 'disconnected') {
      this.startDisconnectedGrace(remoteId, peerConnection, generation);
      return;
    }

    if (state === 'failed') {
      this.clearDisconnectedTimer(remoteId);
      this.requestRecovery(remoteId);
      return;
    }

    if (state === 'closed') {
      this.removeParticipant(remoteId);
    }
  }

  private startDisconnectedGrace(remoteId: string, peerConnection: RTCPeerConnection, generation: number): void {
    if (this.disconnectedTimers.has(remoteId)) return;

    const timer = window.setTimeout(() => {
      if (this.disconnectedTimers.get(remoteId) !== timer) return;
      this.disconnectedTimers.delete(remoteId);
      if (!this.isCurrentPeer(remoteId, peerConnection, generation)) return;
      if (peerConnection.connectionState === 'disconnected' || peerConnection.iceConnectionState === 'disconnected') {
        this.requestRecovery(remoteId);
      }
    }, PeerConnectionService.DISCONNECTED_GRACE_MS);

    this.disconnectedTimers.set(remoteId, timer);
  }

  private clearDisconnectedTimer(remoteId: string): void {
    const timer = this.disconnectedTimers.get(remoteId);
    if (timer !== undefined) clearTimeout(timer);
    this.disconnectedTimers.delete(remoteId);
  }

  private clearRecoveryTimer(remoteId: string): void {
    const timer = this.recoveryTimers.get(remoteId);
    if (timer !== undefined) clearTimeout(timer);
    this.recoveryTimers.delete(remoteId);
  }

  private nextGeneration(remoteId: string): number {
    const generation = (this.peerGenerations.get(remoteId) ?? 0) + 1;
    this.peerGenerations.set(remoteId, generation);
    return generation;
  }

  private isCurrentPeer(remoteId: string, peerConnection: RTCPeerConnection, generation: number): boolean {
    const participant = this.participants().find(p => p.id === remoteId);
    return (this.peerGenerations.get(remoteId) ?? 0) === generation && participant?.peerConnection === peerConnection;
  }

  updateParticipantMute(id: string, muted: boolean): void {
    this.participants.update(list =>
      list.map(p => (p.id === id ? { ...p, muted } : p))
    );
    this.speakingDetector.setMuted(id, muted);
  }

  updateVolume(volume: number): void {
    const level = Math.min(volume / 100, 1);
    this.participants().forEach(p => {
      if (p.audioElement) p.audioElement.volume = level;
    });
  }

  isLivePeer(id: string): boolean {
    const pc = this.participants().find(p => p.id === id)?.peerConnection;
    return !!pc
      && pc.connectionState === 'connected'
      && (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed')
      && pc.signalingState === 'stable';
  }

  livePeerIds(): string[] {
    return this.participants().map(p => p.id).filter(id => this.isLivePeer(id));
  }

  removeNonLivePeers(): void {
    this.participants()
      .filter(p => !this.isLivePeer(p.id))
      .forEach(p => this.removeParticipant(p.id));
  }

  isOfferFromNewPeer(id: string, sdp: string): boolean {
    const pc = this.participants().find(p => p.id === id)?.peerConnection;
    const current = this.readFingerprint(pc?.remoteDescription?.sdp);
    const offered = this.readFingerprint(this.readDescription(sdp)?.sdp);
    return !!current && !!offered && current !== offered;
  }

  hasPendingLocalOffer(id: string): boolean {
    const isCreatingOffer = this.pendingCreates.has(id) && this.peerConfigs.get(id)?.shouldOffer === true;
    const pc = this.participants().find(p => p.id === id)?.peerConnection;
    return isCreatingOffer || pc?.signalingState === 'have-local-offer';
  }

  updateParticipantInfo(id: string, name: string, muted: boolean): void {
    const config = this.peerConfigs.get(id);
    if (config) Object.assign(config, { remoteName: name, muted });
    this.participants.update(list => list.map(p => (p.id === id ? { ...p, name } : p)));
    this.updateParticipantMute(id, muted);
  }

  private serializeNewOffer(remoteId: string, offer: RTCSessionDescriptionInit): string {
    const offerId = crypto.randomUUID();
    this.currentOfferIds.set(remoteId, offerId);
    return this.serializeDescription(offer, offerId);
  }

  private serializeDescription({ type, sdp }: RTCSessionDescriptionInit, offerId?: string): string {
    return JSON.stringify({ type, sdp, offerId });
  }

  private isAnswerToEarlierOffer(remoteId: string, answer: string): boolean {
    const offerId = this.readDescription(answer)?.offerId;
    return offerId !== undefined && offerId !== this.currentOfferIds.get(remoteId);
  }

  private readDescription(description: string): IdentifiedDescription | undefined {
    try {
      return (JSON.parse(description) as IdentifiedDescription | null) ?? undefined;
    } catch {
      return undefined;
    }
  }

  private readFingerprint(sdp: string | undefined): string | undefined {
    return sdp?.match(/^a=fingerprint:(.+)$/m)?.[1].trim().toLowerCase();
  }

  getParticipants(): Participant[] {
    return [...this.participants()];
  }

  async replaceLocalTrack(previousTrack: MediaStreamTrack, nextTrack: MediaStreamTrack): Promise<void> {
    const senders = this.participants()
      .flatMap(participant => participant.peerConnection ? [...participant.peerConnection.getSenders()] : [])
      .filter(sender => sender.track === previousTrack);

    const results = await Promise.allSettled(senders.map(sender => {
      return this.replaceSenderTrack(sender, nextTrack);
    }));
    const failedReplacement = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected'
    );
    if (failedReplacement) {
      const replacedSenders = results.flatMap((result, index) =>
        result.status === 'fulfilled' ? [senders[index]] : []
      );
      await Promise.allSettled(
        [...replacedSenders].reverse().map(sender => this.replaceSenderTrack(sender, previousTrack))
      );
      throw failedReplacement.reason;
    }
  }

  private replaceSenderTrack(sender: RTCRtpSender, track: MediaStreamTrack): Promise<void> {
    try {
      return Promise.resolve(sender.replaceTrack(track));
    } catch (error: unknown) {
      return Promise.reject(error);
    }
  }

  removeParticipant(id: string): void {
    const p = this.participants().find(x => x.id === id);
    this.peerGenerations.set(id, (this.peerGenerations.get(id) ?? 0) + 1);
    this.clearDisconnectedTimer(id);
    this.clearRecoveryTimer(id);
    this.pendingCreates.delete(id);
    this.recoveryInFlight.delete(id);
    this.recoveryAttempts.delete(id);
    this.peerConfigs.delete(id);
    this.pendingOffers.delete(id);
    this.pendingAnswers.delete(id);
    this.currentOfferIds.delete(id);
    this.processingOffers.delete(id);
    this.processingAnswers.delete(id);
    this.iceDrainGates.delete(id);
    this.clearIceRetryTimer(id);
    this.iceQueues.delete(id);
    if (!p) return;
    p.peerConnection?.close();
    this.disposeAudioElement(p.audioElement);
    this.speakingDetector.detach(id);
    this.participants.update(list => list.filter(x => x.id !== id));
  }

  cleanup(): void {
    this.participants().forEach(p => {
      p.peerConnection?.close();
      this.disposeAudioElement(p.audioElement);
      this.speakingDetector.detach(p.id);
    });
    this.participants.set([]);
    this.pendingCreates.clear();
    this.pendingOffers.clear();
    this.pendingAnswers.clear();
    this.currentOfferIds.clear();
    this.processingOffers.clear();
    this.processingAnswers.clear();
    this.iceQueues.clear();
    this.iceDrainGates.clear();
    this.iceRetryTimers.forEach(timer => clearTimeout(timer));
    this.iceRetryTimers.clear();
    this.peerConfigs.clear();
    this.peerGenerations.clear();
    this.recoveryAttempts.clear();
    this.recoveryInFlight.clear();
    this.disconnectedTimers.forEach(timer => clearTimeout(timer));
    this.disconnectedTimers.clear();
    this.recoveryTimers.forEach(timer => clearTimeout(timer));
    this.recoveryTimers.clear();
  }

  async resumeRemoteAudio(): Promise<void> {
    await Promise.all(
      this.participants().map(p =>
        p.audioElement?.paused ? p.audioElement.play().catch(() => {}) : Promise.resolve()
      )
    );
  }

  private disposeAudioElement(audioElement?: HTMLAudioElement): void {
    if (!audioElement) return;
    audioElement.pause();
    audioElement.srcObject = null;
    audioElement.remove();
  }
}
