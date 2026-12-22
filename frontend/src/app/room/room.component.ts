import {
  Component,
  OnInit,
  OnDestroy,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import { CommonModule } from '@angular/common';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { filter, Subscription } from 'rxjs';

import { LanguageSelectorComponent } from '../components/language-selector/language-selector.component';
import { ParticipantComponent } from '../components/participant/participant.component';
import { ConnectionStatusComponent } from '../components/connection-status/connection-status.component';
import { RoomControlsComponent } from '../components/room-controls/room-controls.component';

import { ClientIdService } from '../services/client-id.service';
import { WebSocketService } from '../services/websocket.service';
import { AudioService } from '../services/audio.service';
import { PeerConnectionService } from '../services/peer-connection.service';
import { RoomStateService } from '../services/room-state.service';
import { HealthMonitorService } from '../services/health-monitor.service';
import { SignalingHandlerService } from '../services/signaling-handler.service';
import { PeerOrchestratorService } from '../services/peer-orchestrator.service';
import { SpeakingDetectorService } from '../services/speaking-detector.service';
import { AppReloadService } from '../services/app-reload.service';
import { logMicEvent } from '../services/mic-diagnostics';
import { SELF_PARTICIPANT_ID, type SignalingMessage } from '../models/signaling';

@Component({
  selector: 'app-room',
  standalone: true,
  imports: [
    CommonModule,
    TranslateModule,
    LanguageSelectorComponent,
    ParticipantComponent,
    ConnectionStatusComponent,
    RoomControlsComponent,
  ],
  templateUrl: './room.component.html',
})
export class RoomComponent implements OnInit, OnDestroy {
  private static readonly HIDDEN_RECOVERY_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];

  private readonly router = inject(Router);
  private readonly translate = inject(TranslateService);
  private readonly clientIdService = inject(ClientIdService);
  private readonly peerOrchestrator = inject(PeerOrchestratorService);
  private readonly signalingHandler = inject(SignalingHandlerService);

  protected readonly ws = inject(WebSocketService);
  protected readonly audio = inject(AudioService);
  protected readonly healthMonitor = inject(HealthMonitorService);
  protected readonly peerConnection = inject(PeerConnectionService);
  protected readonly roomState = inject(RoomStateService);
  private readonly speakingDetector = inject(SpeakingDetectorService);
  private readonly appReload = inject(AppReloadService);

  private clientId = '';
  private joinHandled = false;
  private hasCompletedJoin = false;
  private joinSent = false;
  private isProcessingJoin = false;
  private isSubmittingChallenge = false;
  private roomGeneration = 0;
  private challengeSubmissionToken = 0;
  private hasDroppedFromCall = false;
  private isCleaningUp = false;
  private isDestroyed = false;
  private interruptedMicrophoneTrack?: MediaStreamTrack;
  private microphoneRecoveryInFlight = false;
  private microphoneRecoveryToken = 0;
  private hiddenRecoveryAttempts = 0;
  private hiddenRecoveryTimer?: ReturnType<typeof setTimeout>;
  private joinedMutedByInterruption = false;
  private toastTimeout: ReturnType<typeof setTimeout> | null = null;

  protected readonly participantLeftToast = signal<string | null>(null);
  protected readonly participants = this.peerConnection.participants$;
  protected readonly displayName = computed(() => this.roomState.getDisplayName());
  protected readonly errorMessage = computed(() => {
    const key = this.audio.errorMessage$() || this.roomState.getErrorMessage();
    return key ? this.translate.instant(key) : '';
  });
  protected readonly participantCount = computed(() => this.participants().length + 1);
  protected readonly selfSpeaking = this.speakingDetector.isSpeaking(SELF_PARTICIPANT_ID);

  protected isParticipantSpeaking(id: string): boolean {
    return this.speakingDetector.isSpeaking(id)();
  }

  private readonly messageSubscription: Subscription = this.ws.messages$
    .pipe(filter((m): m is SignalingMessage => !!m))
    .subscribe(msg => void this.onSignalingMessage(msg));

  private readonly rejoinSubscription: Subscription = this.ws.rejoinRequired$.subscribe(() => {
    this.handleRejoinRequired();
  });

  private readonly microphoneTrackEndedSubscription: Subscription = this.audio.microphoneTrackEnded$.subscribe(event => {
    if (this.isCleaningUp || this.isDestroyed || this.roomState.getIsLeaving()) return;
    if (event?.recoverable) {
      this.interruptedMicrophoneTrack = event.track;
      this.hiddenRecoveryAttempts = 0;
      void this.recoverInterruptedMicrophone();
      return;
    }
    void this.dropCurrentUser('room.micTrackEnded');
  });

  private readonly visibilityChangeHandler = (): void => {
    logMicEvent('document visibilitychange');
    if (document.visibilityState !== 'visible') return;
    this.clearHiddenRecoveryTimer();
    this.hiddenRecoveryAttempts = 0;
    void this.recoverInterruptedMicrophone();
  };

  private readonly freezeHandler = (): void => logMicEvent('document freeze');
  private readonly resumeHandler = (): void => logMicEvent('document resume');
  private readonly pageHideHandler = (): void => logMicEvent('window pagehide');

  private readonly terminalIssueSubscription: Subscription = this.ws.terminalIssue$.subscribe(issueKey => {
    void this.dropCurrentUser(issueKey);
  });

  private readonly localIssueEffect = effect(() => {
    const issueKey = this.healthMonitor.localIssue();
    if (!issueKey) return;
    if (this.roomState.getIsLeaving()) return;
    void this.dropCurrentUser(issueKey);
  });

  private readonly microphoneEffect = effect(() => {
    const granted = this.audio.microphoneGranted$();
    if (granted !== true || this.isProcessingJoin) return;

    const stream = this.audio.getLocalStream();
    if (!stream || !this.ws.isConnected()) return;
    this.setupLocalTrackMonitoring();

    if (this.joinSent) {
      this.peerOrchestrator.processPendingPeers();
      this.healthMonitor.startMonitoring();
      return;
    }

    if (this.roomState.getPassphrase()) {
      const challenge = this.roomState.getPendingChallenge();
      if (!challenge || !this.roomState.getAwaitingChallenge()) return;
      void this.respondToChallenge(challenge);
      return;
    }

    this.isProcessingJoin = true;
    this.signalingHandler.sendJoin(
      this.displayName(),
      this.audio.isMuted$()
    );
    this.joinSent = true;
    this.startLocalSession();
  });

  constructor() {
    this.clientId = this.clientIdService.getClientId();
  }

  ngOnInit(): void {
    this.roomGeneration++;
    this.isDestroyed = false;
    const state = history.state as { displayName?: string; passphrase?: string };
    this.roomState.initialize(state?.displayName ?? '', state?.passphrase ?? '');

    this.peerConnection.cleanup();
    this.peerOrchestrator.reset();
    this.ws.connect(this.clientId);

    void this.autoRequestMicIfGranted();
    document.addEventListener('click', this.userGestureHandler, { passive: true });
    document.addEventListener('visibilitychange', this.visibilityChangeHandler);
    document.addEventListener('freeze', this.freezeHandler);
    document.addEventListener('resume', this.resumeHandler);
    window.addEventListener('pagehide', this.pageHideHandler);
    this.setupLocalTrackMonitoring();
    this.publishMediaSession();
  }

  ngOnDestroy(): void {
    this.isDestroyed = true;
    this.microphoneRecoveryToken++;
    this.interruptedMicrophoneTrack = undefined;
    document.removeEventListener('visibilitychange', this.visibilityChangeHandler);
    document.removeEventListener('freeze', this.freezeHandler);
    document.removeEventListener('resume', this.resumeHandler);
    window.removeEventListener('pagehide', this.pageHideHandler);
    this.messageSubscription.unsubscribe();
    this.rejoinSubscription.unsubscribe();
    this.microphoneTrackEndedSubscription.unsubscribe();
    this.terminalIssueSubscription.unsubscribe();
    this.cleanup();
    document.removeEventListener('click', this.userGestureHandler);
  }

  protected requestMicrophoneAccess(): void {
    void this.audio.requestMicrophoneAccess();
  }

  protected onToggleMute(): void {
    this.audio.toggleMute();
    if (this.ws.isConnected() && this.roomState.getSelfId()) {
      this.ws.sendMessage({ type: 'mute', muted: this.audio.isMuted$() });
    }
  }

  protected onVolumeChange(volume: number): void {
    this.audio.setVolume(volume);
    this.peerConnection.updateVolume(volume);
  }

  protected onMicLevelChange(level: number): void {
    this.audio.setMicLevel(level);
  }

  protected async leaveRoom(): Promise<void> {
    this.roomState.setIsLeaving(true);
    this.cancelPendingMicrophoneRecovery();
    this.audio.cleanup();
    await this.sendLeaveAndWait();
    this.cleanup();
    this.router.navigate(['/']);
  }

  private async onSignalingMessage(message: SignalingMessage): Promise<void> {
    const deps = {
      onCreatePeer: (id: string, name: string, muted: boolean, shouldOffer: boolean) =>
        this.peerOrchestrator.createPeer(id, name, muted, shouldOffer),
      onCleanup: () => this.cleanup(),
    };

    if (message.type === 'joined' && this.joinHandled && this.roomState.getSelfId() === message['selfId']) {
      return;
    }
    if (message.type === 'joined') {
      this.joinHandled = true;
      this.joinSent = true;
      this.isProcessingJoin = false;
      this.ws.acknowledgeRejoin();
    }

    const outcome = await this.signalingHandler.handleMessage(message, deps);

    if (message.type === 'challenge') {
      if (this.isMicrophoneReady()) await this.respondToChallenge(message['challenge']);
    }

    if (message.type === 'joined') {
      this.peerOrchestrator.processPendingPeers();
      this.announceUnmutedAfterInterruption();
    }

    switch (outcome.action) {
      case 'navigate':
        setTimeout(
          () => this.router.navigate([outcome.path], { state: outcome.state as Record<string, unknown> }),
          outcome.delayMs ?? 1000
        );
        break;
      case 'toast':
        this.participantLeftToast.set(outcome.message);
        if (this.toastTimeout) clearTimeout(this.toastTimeout);
        this.toastTimeout = setTimeout(() => {
          this.participantLeftToast.set(null);
          this.toastTimeout = null;
        }, outcome.duration);
        break;
      case 'reload':
        this.reloadOutdatedClient();
        break;
      default:
        break;
    }
  }

  private reloadOutdatedClient(): void {
    if (this.appReload.reloadOnceForLatestVersion()) return;
    this.router.navigate(['/'], { state: { message: this.translate.instant('room.clientOutdated') } });
  }

  private readonly userGestureHandler = (): void => {
    void this.audio.resumeAudioContext();
    void this.peerConnection.resumeRemoteAudio();
  };

  private handleRejoinRequired(): void {
    if (this.roomState.getIsLeaving() || this.hasDroppedFromCall) return;
    this.roomGeneration++;
    this.challengeSubmissionToken++;
    this.hasCompletedJoin ||= this.joinHandled;

    if (this.hasCompletedJoin) {
      this.signalingHandler.beginResume();
    } else {
      this.peerConnection.cleanup();
      this.roomState.setSelfId('');
    }
    this.peerOrchestrator.reset();
    this.roomState.setPendingChallenge('');
    this.roomState.setAwaitingChallenge(false);
    this.joinHandled = false;
    this.joinSent = false;
    this.isProcessingJoin = false;
    this.isSubmittingChallenge = false;
    if (!this.audio.getLocalStream()) {
      if (this.interruptedMicrophoneTrack) {
        this.rejoinWhileMicrophoneInterrupted();
        return;
      }
      if (this.hasCompletedJoin) void this.dropCurrentUser('room.micTrackEnded');
      return;
    }
    this.resendRetainedJoin();
  }

  private rejoinWhileMicrophoneInterrupted(): void {
    if (this.roomState.getPassphrase()) return;
    this.signalingHandler.sendJoin(this.displayName(), this.resolveJoinMuted());
    this.joinSent = true;
    this.startLocalSession();
  }

  private resolveJoinMuted(): boolean {
    if (!this.interruptedMicrophoneTrack) return this.audio.isMuted$();
    this.joinedMutedByInterruption = true;
    return true;
  }

  private resendRetainedJoin(): void {
    if (this.audio.microphoneGranted$() !== true) return;

    const stream = this.audio.getLocalStream();
    if (!stream) return;

    this.setupLocalTrackMonitoring();
    if (this.roomState.getPassphrase()) {
      const challenge = this.roomState.getPendingChallenge();
      if (challenge && this.roomState.getAwaitingChallenge()) void this.respondToChallenge(challenge);
      return;
    }

    if (!this.roomState.getPassphrase()) {
      this.signalingHandler.sendJoin(this.displayName(), this.audio.isMuted$());
      this.joinSent = true;
    }

    this.startLocalSession();
  }

  private async respondToChallenge(challenge: unknown): Promise<void> {
    const passphrase = this.roomState.getPassphrase();
    if (!this.isMicrophoneReady() || !passphrase || typeof challenge !== 'string' || !challenge) return;
    if (this.isSubmittingChallenge) return;

    const roomGeneration = this.roomGeneration;
    const challengeSubmissionToken = ++this.challengeSubmissionToken;
    const socketGeneration = this.ws.getSocketGeneration();
    this.isSubmittingChallenge = true;
    this.isProcessingJoin = true;
    try {
      const sent = await this.signalingHandler.sendJoinResponse(
        this.displayName(),
        this.resolveJoinMuted(),
        passphrase,
        challenge,
        () => this.isCurrentChallengeSubmission(roomGeneration, challengeSubmissionToken, socketGeneration)
      );
      if (!sent || !this.isCurrentChallengeSubmission(roomGeneration, challengeSubmissionToken, socketGeneration)) return;
      this.joinSent = true;
      this.roomState.setPendingChallenge('');
      this.roomState.setAwaitingChallenge(false);
      this.startLocalSession();
    } finally {
      if (this.roomGeneration !== roomGeneration || this.challengeSubmissionToken !== challengeSubmissionToken) return;
      this.isSubmittingChallenge = false;
      this.isProcessingJoin = false;
    }
  }

  private isCurrentChallengeSubmission(
    roomGeneration: number,
    challengeSubmissionToken: number,
    socketGeneration: number
  ): boolean {
    return this.roomGeneration === roomGeneration
      && this.challengeSubmissionToken === challengeSubmissionToken
      && this.ws.isSocketGenerationCurrent(socketGeneration);
  }

  private isMicrophoneReady(): boolean {
    if (this.interruptedMicrophoneTrack) return true;
    return this.audio.microphoneGranted$() === true && !!this.audio.getLocalStream();
  }

  private startLocalSession(): void {
    this.ws.startHeartbeat();
    this.ws.setupActivityTracking();
    this.healthMonitor.startMonitoring();
  }

  private setupLocalTrackMonitoring(): void {
    const track = this.audio.getLocalAudioTrack();
    if (!track || this.audio.isRawCaptureTrack(track)) return;
    track.onended = () => {
      if (this.isCleaningUp || this.roomState.getIsLeaving()) return;
      void this.dropCurrentUser('room.micTrackEnded');
    };
  }

  private async recoverInterruptedMicrophone(): Promise<void> {
    const interruptedTrack = this.interruptedMicrophoneTrack;
    if (
      !interruptedTrack ||
      this.isCleaningUp ||
      this.isDestroyed ||
      this.roomState.getIsLeaving() ||
      this.microphoneRecoveryInFlight
    ) return;

    this.microphoneRecoveryInFlight = true;
    const recoveryToken = ++this.microphoneRecoveryToken;
    try {
      const recovered = await this.audio.requestMicrophoneAccess();
      if (
        recoveryToken !== this.microphoneRecoveryToken ||
        this.isCleaningUp ||
        this.isDestroyed ||
        this.roomState.getIsLeaving()
      ) return;

      if (!recovered && document.visibilityState !== 'visible') {
        this.scheduleHiddenRecoveryRetry();
        return;
      }

      if (!recovered) {
        this.interruptedMicrophoneTrack = undefined;
        await this.dropCurrentUser(this.audio.errorMessage$() || 'room.micTrackEnded');
        return;
      }

      if (this.interruptedMicrophoneTrack === interruptedTrack) {
        this.interruptedMicrophoneTrack = undefined;
      }
      this.clearHiddenRecoveryTimer();
      this.announceUnmutedAfterInterruption();
    } finally {
      if (recoveryToken === this.microphoneRecoveryToken) this.microphoneRecoveryInFlight = false;
    }
  }

  private scheduleHiddenRecoveryRetry(): void {
    const delays = RoomComponent.HIDDEN_RECOVERY_RETRY_DELAYS_MS;
    if (this.hiddenRecoveryAttempts >= delays.length) return;
    const delay = delays[this.hiddenRecoveryAttempts++];
    this.hiddenRecoveryTimer = setTimeout(() => {
      this.hiddenRecoveryTimer = undefined;
      void this.recoverInterruptedMicrophone();
    }, delay);
  }

  private clearHiddenRecoveryTimer(): void {
    if (this.hiddenRecoveryTimer === undefined) return;
    clearTimeout(this.hiddenRecoveryTimer);
    this.hiddenRecoveryTimer = undefined;
  }

  private announceUnmutedAfterInterruption(): void {
    if (!this.joinedMutedByInterruption || this.interruptedMicrophoneTrack) return;
    if (this.audio.isMuted$()) {
      this.joinedMutedByInterruption = false;
      return;
    }
    if (!this.ws.isConnected() || !this.roomState.getSelfId()) return;
    this.joinedMutedByInterruption = false;
    this.ws.sendMessage({ type: 'mute', muted: false });
  }

  private publishMediaSession(): void {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: 'Defender ChatRoom' });
    navigator.mediaSession.playbackState = 'playing';
  }

  private clearMediaSession(): void {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = null;
    navigator.mediaSession.playbackState = 'none';
  }

  private cancelPendingMicrophoneRecovery(): void {
    this.microphoneRecoveryToken++;
    this.interruptedMicrophoneTrack = undefined;
    this.joinedMutedByInterruption = false;
    this.clearHiddenRecoveryTimer();
  }

  private async sendLeaveAndWait(): Promise<void> {
    if (this.ws.isConnected() && this.roomState.getSelfId()) {
      try {
        this.ws.sendMessage({ type: 'leave' });
        await new Promise(r => setTimeout(r, 100));
      } catch {
      }
    }
  }

  private cleanup(): void {
    if (this.isCleaningUp) return;
    this.isCleaningUp = true;
    this.cancelPendingMicrophoneRecovery();
    this.roomGeneration++;
    this.challengeSubmissionToken++;
    try {
      if (this.toastTimeout) {
        clearTimeout(this.toastTimeout);
        this.toastTimeout = null;
      }
      this.participantLeftToast.set(null);
      this.healthMonitor.stopMonitoring();
      this.isProcessingJoin = false;
      this.isSubmittingChallenge = false;
      this.joinHandled = false;
      this.hasCompletedJoin = false;
      this.joinSent = false;
      this.signalingHandler.endResume();
      this.peerOrchestrator.reset();
      this.ws.disconnect();
      this.peerConnection.cleanup();
      this.audio.cleanup();
      this.clearMediaSession();
    } finally {
      this.isCleaningUp = false;
    }
  }

  private async dropCurrentUser(reasonKey: string): Promise<void> {
    if (this.hasDroppedFromCall) {
      return;
    }

    this.roomGeneration++;
    this.challengeSubmissionToken++;
    this.hasDroppedFromCall = true;
    this.roomState.setIsLeaving(true);
    this.cancelPendingMicrophoneRecovery();
    this.audio.cleanup();
    await this.sendLeaveAndWait();
    this.cleanup();
    this.router.navigate(['/'], { state: { message: this.translate.instant(reasonKey) } });
  }

  private async autoRequestMicIfGranted(): Promise<void> {
    if (!('permissions' in navigator)) return;
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      if (status.state === 'granted') {
        await this.audio.requestMicrophoneAccess();
      }
    } catch {
    }
  }
}
