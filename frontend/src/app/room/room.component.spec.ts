import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { TranslateService } from '@ngx-translate/core';
import { merge, Subject } from 'rxjs';

import { RoomComponent } from './room.component';
import { AudioService } from '../services/audio.service';
import { ClientIdService } from '../services/client-id.service';
import { HealthMonitorService } from '../services/health-monitor.service';
import { PeerConnectionService } from '../services/peer-connection.service';
import { PeerOrchestratorService } from '../services/peer-orchestrator.service';
import { RoomStateService } from '../services/room-state.service';
import { SignalingHandlerService } from '../services/signaling-handler.service';
import { SpeakingDetectorService } from '../services/speaking-detector.service';
import { WebSocketService } from '../services/websocket.service';
import { AppReloadService } from '../services/app-reload.service';

describe('RoomComponent reconnect handling', () => {
  let component: RoomComponent;
  let messages$: Subject<Record<string, unknown>>;
  let rejoinRequired$: Subject<void>;
  let rawTrackEnded$: Subject<void>;
  let mobileTrackEnded$: Subject<{ track: MediaStreamTrack; recoverable: boolean }>;
  let terminalIssue$: Subject<string>;
  let wsMock: any;
  let audioMock: any;
  let peerConnectionMock: any;
  let realAudioService: AudioService;
  let peerOrchestratorMock: any;
  let signalingMock: any;
  let roomStateMock: any;
  let routerMock: jasmine.SpyObj<Router>;
  let appReloadMock: jasmine.SpyObj<AppReloadService>;
  let granted: ReturnType<typeof signal<boolean>>;
  let participants: ReturnType<typeof signal<any[]>>;
  let localStream: MediaStream;
  let localTrack: MediaStreamTrack;

  beforeEach(() => {
    messages$ = new Subject<Record<string, unknown>>();
    rejoinRequired$ = new Subject<void>();
    rawTrackEnded$ = new Subject<void>();
    mobileTrackEnded$ = new Subject<{ track: MediaStreamTrack; recoverable: boolean }>();
    terminalIssue$ = new Subject<string>();
    granted = signal(false);
    participants = signal<any[]>([]);
    localTrack = { readyState: 'live', onended: null } as unknown as MediaStreamTrack;
    localStream = { getAudioTracks: () => [localTrack] } as unknown as MediaStream;

    wsMock = jasmine.createSpyObj<any>('WebSocketService', [
      'connect',
      'sendMessage',
      'disconnect',
      'startHeartbeat',
      'setupActivityTracking',
      'acknowledgeRejoin',
      'isConnected',
      'getSocketGeneration',
      'isSocketGenerationCurrent',
    ]);
    wsMock.isConnected.and.returnValue(true);
    wsMock.getSocketGeneration.and.returnValue(1);
    wsMock.isSocketGenerationCurrent.and.returnValue(true);
    wsMock.messages$ = messages$.asObservable();
    wsMock.rejoinRequired$ = rejoinRequired$.asObservable();
    wsMock.terminalIssue$ = terminalIssue$.asObservable();

    audioMock = jasmine.createSpyObj<any>('AudioService', [
      'getLocalStream',
      'getLocalAudioTrack',
      'isRawCaptureTrack',
      'cleanup',
      'requestMicrophoneAccess',
      'toggleMute',
      'setVolume',
      'setMicLevel',
      'resumeAudioContext',
    ]);
    audioMock.microphoneGranted$ = granted.asReadonly();
    audioMock.microphoneTrackEnded$ = rawTrackEnded$.asObservable();
    audioMock.errorMessage$ = signal('').asReadonly();
    audioMock.isMuted$ = signal(false).asReadonly();
    audioMock.volume$ = signal(100).asReadonly();
    audioMock.micLevel$ = signal(100).asReadonly();
    audioMock.micGainAvailable$ = signal(false).asReadonly();
    audioMock.getLocalStream.and.returnValue(localStream);
    audioMock.getLocalAudioTrack.and.returnValue(localTrack);
    audioMock.requestMicrophoneAccess.and.resolveTo(true);
    audioMock.resumeAudioContext.and.resolveTo();

    peerConnectionMock = jasmine.createSpyObj<any>('PeerConnectionService', [
      'cleanup',
      'updateVolume',
      'resumeRemoteAudio',
      'getParticipants',
    ]);
    peerConnectionMock.participants$ = participants.asReadonly();
    peerConnectionMock.getParticipants.and.returnValue([]);
    peerConnectionMock.resumeRemoteAudio.and.resolveTo();

    const speakingDetectorMock = jasmine.createSpyObj<SpeakingDetectorService>('SpeakingDetectorService', [
      'attach',
      'setMuted',
      'detach',
      'isSpeaking',
      'dispose',
      'useAudioContext',
    ]);
    realAudioService = new AudioService(peerConnectionMock, speakingDetectorMock);
    audioMock.microphoneTrackEnded$ = merge(
      rawTrackEnded$.asObservable(),
      mobileTrackEnded$.asObservable(),
      realAudioService.microphoneTrackEnded$
    );

    peerOrchestratorMock = jasmine.createSpyObj<any>(
      'PeerOrchestratorService',
      ['reset', 'processPendingPeers', 'createPeer']
    );
    (peerOrchestratorMock.createPeer as jasmine.Spy).and.resolveTo(true);

    signalingMock = jasmine.createSpyObj<any>(
      'SignalingHandlerService',
      ['handleMessage', 'sendJoin', 'sendJoinResponse', 'beginResume', 'endResume']
    );
    (signalingMock.handleMessage as jasmine.Spy).and.resolveTo({ action: 'none' });
    (signalingMock.sendJoinResponse as jasmine.Spy).and.resolveTo(true);

    let displayName = '';
    let passphrase = '';
    let selfId = '';
    let awaitingChallenge = false;
    let isLeaving = false;
    roomStateMock = jasmine.createSpyObj<any>('RoomStateService', [
      'initialize',
      'getDisplayName',
      'getPassphrase',
      'getSelfId',
      'setSelfId',
      'setPendingChallenge',
      'getAwaitingChallenge',
      'getPendingChallenge',
      'setAwaitingChallenge',
      'getIsLeaving',
      'setIsLeaving',
      'getErrorMessage',
    ]);
    roomStateMock.initialize.and.callFake((name: string, secret: string) => {
      displayName = name;
      passphrase = secret;
    });
    roomStateMock.getDisplayName.and.callFake(() => displayName);
    roomStateMock.getPassphrase.and.callFake(() => passphrase);
    roomStateMock.getSelfId.and.callFake(() => selfId);
    roomStateMock.setSelfId.and.callFake((id: string) => { selfId = id; });
    roomStateMock.getAwaitingChallenge.and.callFake(() => awaitingChallenge);
    roomStateMock.setAwaitingChallenge.and.callFake((value: boolean) => { awaitingChallenge = value; });
    roomStateMock.getIsLeaving.and.callFake(() => isLeaving);
    roomStateMock.setIsLeaving.and.callFake((value: boolean) => { isLeaving = value; });
    roomStateMock.getErrorMessage.and.returnValue('');

    const healthMonitorMock = jasmine.createSpyObj<any>('HealthMonitorService', [
      'startMonitoring',
      'stopMonitoring',
    ]);
    healthMonitorMock.localIssue = signal<string | null>(null).asReadonly();

    routerMock = jasmine.createSpyObj<Router>('Router', ['navigate']);
    appReloadMock = jasmine.createSpyObj<AppReloadService>('AppReloadService', ['reloadOnceForLatestVersion']);
    appReloadMock.reloadOnceForLatestVersion.and.returnValue(true);

    TestBed.configureTestingModule({
      providers: [
        { provide: Router, useValue: routerMock },
        { provide: TranslateService, useValue: { instant: (key: string) => key } },
        { provide: ClientIdService, useValue: { getClientId: () => 'client-1' } },
        { provide: PeerOrchestratorService, useValue: peerOrchestratorMock },
        { provide: SignalingHandlerService, useValue: signalingMock },
        { provide: WebSocketService, useValue: wsMock },
        { provide: AudioService, useValue: audioMock },
        { provide: PeerConnectionService, useValue: peerConnectionMock },
        { provide: RoomStateService, useValue: roomStateMock },
        { provide: HealthMonitorService, useValue: healthMonitorMock },
        { provide: AppReloadService, useValue: appReloadMock },
      ],
    });

    history.replaceState({ displayName: 'Alice', passphrase: '' }, '');
    component = TestBed.runInInjectionContext(() => new RoomComponent());
    component.ngOnInit();
    granted.set(true);
    TestBed.tick();
  });

  afterEach(() => {
    component.ngOnDestroy();
    realAudioService.cleanup();
  });

  it('reconnectRequired_CleansPeersAndResendsJoinWithoutCleaningAudio', () => {
    peerConnectionMock.cleanup.calls.reset();
    peerOrchestratorMock.reset.calls.reset();
    signalingMock.sendJoin.calls.reset();

    rejoinRequired$.next();

    expect(peerConnectionMock.cleanup).toHaveBeenCalledTimes(1);
    expect(peerOrchestratorMock.reset).toHaveBeenCalledTimes(1);
    expect(signalingMock.sendJoin).toHaveBeenCalledWith('Alice', false);
    expect(audioMock.cleanup).not.toHaveBeenCalled();
    expect(audioMock.getLocalStream()).toBe(localStream);
  });

  const completeInitialJoin = async (): Promise<void> => {
    messages$.next({ type: 'joined', selfId: 'client-1', participants: [] });
    await Promise.resolve();
    await Promise.resolve();
    peerConnectionMock.cleanup.calls.reset();
    peerOrchestratorMock.reset.calls.reset();
    roomStateMock.setSelfId.calls.reset();
    signalingMock.sendJoin.calls.reset();
  };

  it('reconnectBeforeInitialJoin_DoesNotStartAResume', () => {
    rejoinRequired$.next();

    expect(signalingMock.beginResume).not.toHaveBeenCalled();
  });

  it('reconnectAfterCompletedJoin_KeepsLivePeersAndSelfIdAndResumes', async () => {
    await completeInitialJoin();

    rejoinRequired$.next();

    expect(signalingMock.beginResume).toHaveBeenCalledTimes(1);
    expect(peerConnectionMock.cleanup).not.toHaveBeenCalled();
    expect(roomStateMock.setSelfId).not.toHaveBeenCalled();
    expect(peerOrchestratorMock.reset).toHaveBeenCalledTimes(1);
    expect(signalingMock.sendJoin).toHaveBeenCalledOnceWith('Alice', false);
    expect(audioMock.cleanup).not.toHaveBeenCalled();
  });

  it('secondLossBeforeResumeCompletes_StillResumes', async () => {
    await completeInitialJoin();

    rejoinRequired$.next();
    rejoinRequired$.next();

    expect(signalingMock.beginResume).toHaveBeenCalledTimes(2);
    expect(peerConnectionMock.cleanup).not.toHaveBeenCalled();
  });

  it('leavingTheRoom_EndsTheResume', () => {
    (component as any).cleanup();

    expect(signalingMock.endResume).toHaveBeenCalled();
  });

  it('reconnectBeforeInitialJoin_WaitsForMicrophoneAndJoinsOnceAfterGrant', async () => {
    (component as any).joinHandled = false;
    (component as any).joinSent = false;
    (component as any).hasDroppedFromCall = false;
    audioMock.getLocalStream.and.returnValue(undefined);
    granted.set(false);
    signalingMock.sendJoin.calls.reset();
    audioMock.cleanup.calls.reset();
    routerMock.navigate.calls.reset();

    rejoinRequired$.next();
    await Promise.resolve();
    await Promise.resolve();

    expect(audioMock.cleanup).not.toHaveBeenCalled();
    expect(routerMock.navigate).not.toHaveBeenCalled();

    audioMock.getLocalStream.and.returnValue(localStream);
    granted.set(true);
    TestBed.tick();
    await Promise.resolve();

    expect(signalingMock.sendJoin).toHaveBeenCalledTimes(1);
  });

  it('initialJoin_RequiresGrantedStatusEvenWhenStreamAlreadyExists', async () => {
    (component as any).joinHandled = false;
    (component as any).joinSent = false;
    (component as any).isProcessingJoin = false;
    signalingMock.sendJoin.calls.reset();
    audioMock.microphoneGranted$ = (() => 'requesting') as any;

    granted.set(false);
    TestBed.tick();
    await Promise.resolve();

    expect(audioMock.getLocalStream()).toBe(localStream);
    expect(signalingMock.sendJoin).not.toHaveBeenCalled();

    rejoinRequired$.next();

    expect(signalingMock.sendJoin).not.toHaveBeenCalled();
  });

  it('cleanup_DoesNotReenterTrackEndedDropHandler', async () => {
    audioMock.cleanup.and.callFake(() => localTrack.onended?.(new Event('ended')));
    routerMock.navigate.calls.reset();

    (component as any).cleanup();
    await Promise.resolve();
    await Promise.resolve();

    expect(routerMock.navigate).not.toHaveBeenCalled();
  });

  it('rawMicrophoneTrackEnded_DropsUserWithoutProcessedTrackStopEvent', async () => {
    routerMock.navigate.calls.reset();
    (component as any).hasDroppedFromCall = false;

    rawTrackEnded$.next();
    await Promise.resolve();
    await Promise.resolve();

    expect(routerMock.navigate).toHaveBeenCalledWith(
      ['/'],
      { state: { message: 'room.micTrackEnded' } }
    );
  });

  it('rawAudioServiceEvent_DropsRoomExactlyOnceWithoutProcessedStopReentry', async () => {
    type ScriptedTrack = {
      readyState: MediaStreamTrackState;
      onended: ((event: Event) => void) | null;
      stop: jasmine.Spy;
    };
    const rawTrack: ScriptedTrack = {
      readyState: 'live' as MediaStreamTrackState,
      onended: null,
      stop: jasmine.createSpy('raw.stop').and.callFake(() => {
        rawTrack.readyState = 'ended';
        rawTrack.onended?.(new Event('ended'));
      }),
    };
    const processedTrack: ScriptedTrack = {
      readyState: 'live' as MediaStreamTrackState,
      onended: null,
      stop: jasmine.createSpy('processed.stop').and.callFake(() => {
        processedTrack.readyState = 'ended';
        processedTrack.onended?.(new Event('ended'));
      }),
    };
    audioMock.getLocalAudioTrack.and.returnValue(processedTrack as unknown as MediaStreamTrack);
    (component as any).setupLocalTrackMonitoring();
    const dropCurrentUser = spyOn<any>(component, 'dropCurrentUser').and.resolveTo();
    const rawTrackEndedHandler = () => (realAudioService as any).handleRawCaptureTrackEnded(rawTrack);
    (realAudioService as any).rawCaptureTrack = rawTrack;
    (realAudioService as any).localAudioTrack = processedTrack;
    (realAudioService as any).rawTrackEndedHandler = rawTrackEndedHandler;
    rawTrack.onended = rawTrackEndedHandler;

    rawTrack.onended(new Event('ended'));
    await Promise.resolve();
    await Promise.resolve();

    expect(dropCurrentUser).toHaveBeenCalledTimes(1);
    expect(processedTrack.onended).toBeNull();
  });

  it('directCaptureTrack_KeepsAudioServiceOnendedHandler', () => {
    const audioServiceHandler = () => {};
    localTrack.onended = audioServiceHandler;
    audioMock.getLocalStream.and.returnValue(localStream);
    audioMock.getLocalAudioTrack.and.returnValue(localTrack);
    audioMock.isRawCaptureTrack.and.returnValue(true);

    (component as any).setupLocalTrackMonitoring();

    expect(localTrack.onended).toBe(audioServiceHandler);
  });

  it('mobileTrackEnd_RecoversWhileHiddenAndKeepsRemoteAudioAlive', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('hidden');
    const remoteStream = new MediaStream();
    const remoteAudio = document.createElement('audio');
    remoteAudio.srcObject = remoteStream;
    spyOn(remoteAudio, 'pause');
    const peerConnection = { close: jasmine.createSpy('peerConnection.close') };
    const participant = { id: 'peer-1', name: 'Bob', muted: false, peerConnection, audioElement: remoteAudio };
    participants.set([participant]);
    peerConnectionMock.cleanup.calls.reset();
    audioMock.cleanup.calls.reset();

    let resolveRecovery!: (recovered: boolean) => void;
    audioMock.requestMicrophoneAccess.and.returnValue(new Promise<boolean>(resolve => {
      resolveRecovery = resolve;
    }));
    mobileTrackEnded$.next({ track: localTrack, recoverable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(1);

    resolveRecovery(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(peerConnectionMock.cleanup).not.toHaveBeenCalled();
    expect(participants()).toEqual([participant]);
    expect(remoteAudio.srcObject).toBe(remoteStream);
    expect(remoteAudio.pause).not.toHaveBeenCalled();
    expect(routerMock.navigate).not.toHaveBeenCalled();
  });

  it('mobileTrackEnd_RetriesOnVisibleAfterHiddenFailureAndDropsOnVisibleFailure', async () => {
    jasmine.clock().install();
    try {
      const visibility = spyOnProperty(document, 'visibilityState', 'get').and.returnValue('hidden');
      audioMock.requestMicrophoneAccess.and.resolveTo(false);

      mobileTrackEnded$.next({ track: localTrack, recoverable: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(1);
      expect(routerMock.navigate).not.toHaveBeenCalled();

      visibility.and.returnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
      expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(2);

      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(routerMock.navigate).toHaveBeenCalled();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('mobileTrackEnd_RetriesWithBackoffWhileHiddenAndStopsAfterMaxAttempts', async () => {
    jasmine.clock().install();
    try {
      spyOnProperty(document, 'visibilityState', 'get').and.returnValue('hidden');
      audioMock.requestMicrophoneAccess.and.resolveTo(false);
      const flush = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };

      mobileTrackEnded$.next({ track: localTrack, recoverable: true });
      await flush();
      expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(1);

      for (const [index, delay] of [2000, 4000, 8000, 16000, 30000].entries()) {
        jasmine.clock().tick(delay - 1);
        await flush();
        expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(index + 1);
        jasmine.clock().tick(1);
        await flush();
        expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(index + 2);
      }

      jasmine.clock().tick(120000);
      await flush();
      expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(6);
      expect(routerMock.navigate).not.toHaveBeenCalled();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('rejoinWhileMicrophoneInterrupted_SendsMutedJoinAndAnnouncesUnmuteAfterRecovery', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('hidden');
    (component as any).joinHandled = true;
    (component as any).joinSent = true;
    audioMock.getLocalStream.and.returnValue(undefined);
    granted.set(false);
    signalingMock.sendJoin.calls.reset();
    wsMock.sendMessage.calls.reset();
    let resolveRecovery!: (recovered: boolean) => void;
    audioMock.requestMicrophoneAccess.and.returnValue(new Promise<boolean>(resolve => {
      resolveRecovery = resolve;
    }));

    mobileTrackEnded$.next({ track: localTrack, recoverable: true });
    rejoinRequired$.next();

    expect(signalingMock.sendJoin).toHaveBeenCalledOnceWith('Alice', true);
    expect(wsMock.startHeartbeat).toHaveBeenCalled();
    expect(routerMock.navigate).not.toHaveBeenCalled();

    roomStateMock.setSelfId('self-1');
    audioMock.getLocalStream.and.returnValue(localStream);
    granted.set(true);
    resolveRecovery(true);
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(signalingMock.sendJoin).toHaveBeenCalledTimes(1);
    expect(wsMock.sendMessage).toHaveBeenCalledWith({ type: 'mute', muted: false });
  });

  it('leaveRoom_CleansAudioBeforePendingRecoveryCanResolve', async () => {
    spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
    let resolveRecovery!: (recovered: boolean) => void;
    const recovery = new Promise<boolean>(resolve => { resolveRecovery = resolve; });
    audioMock.requestMicrophoneAccess.and.returnValue(recovery);
    mobileTrackEnded$.next({ track: localTrack, recoverable: true });
    expect(audioMock.requestMicrophoneAccess).toHaveBeenCalledTimes(1);
    roomStateMock.getSelfId.and.returnValue('client-1');
    audioMock.cleanup.calls.reset();

    const leaving = (component as any).leaveRoom() as Promise<void>;

    expect(audioMock.cleanup).toHaveBeenCalledTimes(1);
    resolveRecovery(true);
    await leaving;
    await Promise.resolve();

    expect(routerMock.navigate).toHaveBeenCalledWith(['/']);
  });

  it('passphraseChallenge_WaitsForMicrophoneBeforeJoinResponse', async () => {
    roomStateMock.getPassphrase.and.returnValue('secret');
    roomStateMock.getPendingChallenge.and.returnValue('fresh-challenge');
    roomStateMock.getAwaitingChallenge.and.returnValue(true);
    audioMock.getLocalStream.and.returnValue(undefined);
    granted.set(false);
    (component as any).isProcessingJoin = false;
    (component as any).joinSent = false;
    signalingMock.sendJoinResponse.calls.reset();

    messages$.next({ type: 'challenge', challenge: 'fresh-challenge' });
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(signalingMock.sendJoinResponse).not.toHaveBeenCalled();

    audioMock.getLocalStream.and.returnValue(localStream);
    granted.set(true);
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(signalingMock.sendJoinResponse).toHaveBeenCalledTimes(1);
  });

  it('joinedMessage_AcknowledgesRejoinAndRebuildsParticipants', async () => {
    rejoinRequired$.next();
    peerOrchestratorMock.processPendingPeers.calls.reset();
    wsMock.acknowledgeRejoin.calls.reset();

    messages$.next({
      type: 'joined',
      selfId: 'client-1',
      participants: [{ id: 'client-1', name: 'Alice', muted: false }],
    });
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(wsMock.acknowledgeRejoin).toHaveBeenCalledTimes(1);
    expect(peerOrchestratorMock.processPendingPeers).toHaveBeenCalledTimes(1);
  });

  it('signalingBurst_ProcessesEveryMessageInOrderWithoutCoalescing', async () => {
    signalingMock.handleMessage.calls.reset();
    const offer = { type: 'offer', fromId: 'peer-2', sdp: '{"type":"offer"}' };
    const firstIce = { type: 'ice', fromId: 'peer-2', candidate: '{"candidate":"a"}' };
    const secondIce = { type: 'ice', fromId: 'peer-2', candidate: '{"candidate":"b"}' };

    messages$.next(offer);
    messages$.next(firstIce);
    messages$.next(secondIce);
    TestBed.tick();
    await Promise.resolve();

    const handled = signalingMock.handleMessage.calls.allArgs().map((args: unknown[]) => args[0]);
    expect(handled).toEqual([offer, firstIce, secondIce]);
  });

  it('clientOutdatedOutcome_ReloadsAppWithoutNavigating', async () => {
    signalingMock.handleMessage.and.resolveTo({ action: 'reload' });
    routerMock.navigate.calls.reset();

    messages$.next({ type: 'join-error', code: 'client-outdated' });
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(appReloadMock.reloadOnceForLatestVersion).toHaveBeenCalledTimes(1);
    expect(routerMock.navigate).not.toHaveBeenCalled();
  });

  it('clientOutdatedOutcome_AfterReloadAlreadyTried_NavigatesHomeWithMessage', async () => {
    signalingMock.handleMessage.and.resolveTo({ action: 'reload' });
    appReloadMock.reloadOnceForLatestVersion.and.returnValue(false);
    routerMock.navigate.calls.reset();

    messages$.next({ type: 'join-error', code: 'client-outdated' });
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(routerMock.navigate).toHaveBeenCalledWith(['/'], { state: { message: 'room.clientOutdated' } });
  });

  it('destroy_StopsProcessingSignalingMessages', () => {
    component.ngOnDestroy();
    signalingMock.handleMessage.calls.reset();

    messages$.next({ type: 'ice', fromId: 'peer-2', candidate: '{"candidate":"a"}' });
    TestBed.tick();

    expect(signalingMock.handleMessage).not.toHaveBeenCalled();
  });

  it('passphraseReconnect_WaitsForServerChallengeThenUsesRetainedPassphrase', async () => {
    roomStateMock.getPassphrase.and.returnValue('secret');
    roomStateMock.getAwaitingChallenge.and.returnValue(false);
    roomStateMock.getPendingChallenge.and.returnValue('fresh-challenge');
    signalingMock.sendJoin.calls.reset();

    rejoinRequired$.next();

    expect(signalingMock.sendJoin).not.toHaveBeenCalled();

    messages$.next({ type: 'challenge', challenge: 'fresh-challenge' });
    TestBed.tick();
    await Promise.resolve();
    await Promise.resolve();

    expect(signalingMock.sendJoinResponse).toHaveBeenCalledWith(
      'Alice',
      false,
      'secret',
      'fresh-challenge',
      jasmine.any(Function)
    );
    expect(audioMock.cleanup).not.toHaveBeenCalled();
    expect(wsMock.disconnect).not.toHaveBeenCalled();
  });

  it('staleChallengeResponse_DoesNotClearFreshChallengeState', async () => {
    let resolveResponse!: () => void;
    let isSessionCurrent!: () => boolean;
    roomStateMock.getPassphrase.and.returnValue('secret');
    (signalingMock.sendJoinResponse as jasmine.Spy).and.callFake((
      _name: string,
      _muted: boolean,
      _passphrase: string,
      _challenge: string,
      current: () => boolean
    ) => {
      isSessionCurrent = current;
      return new Promise<boolean>(resolve => {
        resolveResponse = () => resolve(isSessionCurrent());
      })
    });
    roomStateMock.setPendingChallenge.calls.reset();
    roomStateMock.setAwaitingChallenge.calls.reset();

    messages$.next({ type: 'challenge', challenge: 'fresh-challenge' });
    TestBed.tick();
    await Promise.resolve();
    wsMock.isSocketGenerationCurrent.and.returnValue(false);

    resolveResponse();
    await Promise.resolve();
    await Promise.resolve();

    expect(roomStateMock.setPendingChallenge).not.toHaveBeenCalled();
    expect(roomStateMock.setAwaitingChallenge).not.toHaveBeenCalled();
  });

  it('overlappingChallengeResponses_FenceStaleCompletionByRoomGeneration', async () => {
    type PendingResponse = { resolve: () => void };
    const pendingResponses: PendingResponse[] = [];
    let sentResponses = 0;
    roomStateMock.getPassphrase.and.returnValue('secret');
    wsMock.getSocketGeneration.and.returnValue(1);
    wsMock.isSocketGenerationCurrent.and.returnValue(true);
    (signalingMock.sendJoinResponse as jasmine.Spy).and.callFake((
      _name: string,
      _muted: boolean,
      _passphrase: string,
      _challenge: string,
      isSessionCurrent: () => boolean
    ) => new Promise<boolean>(resolve => {
      pendingResponses.push({
        resolve: () => {
          const shouldSend = isSessionCurrent();
          if (shouldSend) sentResponses++;
          resolve(shouldSend);
        },
      });
    }));

    (component as any).joinSent = false;
    (component as any).isProcessingJoin = false;
    (component as any).isSubmittingChallenge = false;
    const staleResponse = (component as any).respondToChallenge('stale-challenge') as Promise<void>;
    await Promise.resolve();
    expect(pendingResponses).toHaveSize(1);

    rejoinRequired$.next();
    const freshResponse = (component as any).respondToChallenge('fresh-challenge') as Promise<void>;
    await Promise.resolve();
    expect(pendingResponses).toHaveSize(2);
    expect((component as any).isSubmittingChallenge).toBeTrue();
    expect((component as any).isProcessingJoin).toBeTrue();

    pendingResponses[0].resolve();
    await staleResponse;

    expect(sentResponses).toBe(0);
    expect((component as any).isSubmittingChallenge).toBeTrue();
    expect((component as any).isProcessingJoin).toBeTrue();
    expect((component as any).joinSent).toBeFalse();

    pendingResponses[1].resolve();
    await freshResponse;

    expect(sentResponses).toBe(1);
    expect((component as any).isSubmittingChallenge).toBeFalse();
    expect((component as any).isProcessingJoin).toBeFalse();
  });

  it('rawDrop_InvalidatesChallengeBeforeDelayedResponseCompletes', async () => {
    const pendingResponses: Array<() => void> = [];
    let sentResponses = 0;
    roomStateMock.getPassphrase.and.returnValue('secret');
    roomStateMock.setSelfId('client-1');
    (component as any).joinSent = false;
    (component as any).isProcessingJoin = false;
    (component as any).isSubmittingChallenge = false;
    (component as any).hasDroppedFromCall = false;
    (signalingMock.sendJoinResponse as jasmine.Spy).and.callFake((
      _name: string,
      _muted: boolean,
      _passphrase: string,
      _challenge: string,
      isSessionCurrent: () => boolean
    ) => new Promise<boolean>(resolve => {
      pendingResponses.push(() => {
        const shouldSend = isSessionCurrent();
        if (shouldSend) sentResponses++;
        resolve(shouldSend);
      });
    }));

    const staleResponse = (component as any).respondToChallenge('raw-challenge') as Promise<void>;
    await Promise.resolve();
    expect(pendingResponses).toHaveSize(1);

    rawTrackEnded$.next();
    (component as any).isSubmittingChallenge = true;
    (component as any).isProcessingJoin = true;
    pendingResponses[0]();
    await staleResponse;

    expect(sentResponses).toBe(0);
    expect((component as any).isSubmittingChallenge).toBeTrue();
    expect((component as any).isProcessingJoin).toBeTrue();
    expect((component as any).joinSent).toBeFalse();

    await new Promise(resolve => setTimeout(resolve, 120));
  });

  it('terminalDrop_InvalidatesChallengeBeforeDelayedResponseCompletes', async () => {
    const pendingResponses: Array<() => void> = [];
    let sentResponses = 0;
    roomStateMock.getPassphrase.and.returnValue('secret');
    roomStateMock.setSelfId('client-1');
    (component as any).joinSent = false;
    (component as any).isProcessingJoin = false;
    (component as any).isSubmittingChallenge = false;
    (component as any).hasDroppedFromCall = false;
    (signalingMock.sendJoinResponse as jasmine.Spy).and.callFake((
      _name: string,
      _muted: boolean,
      _passphrase: string,
      _challenge: string,
      isSessionCurrent: () => boolean
    ) => new Promise<boolean>(resolve => {
      pendingResponses.push(() => {
        const shouldSend = isSessionCurrent();
        if (shouldSend) sentResponses++;
        resolve(shouldSend);
      });
    }));

    const staleResponse = (component as any).respondToChallenge('terminal-challenge') as Promise<void>;
    await Promise.resolve();
    expect(pendingResponses).toHaveSize(1);

    terminalIssue$.next('room.failedToReconnect');
    (component as any).isSubmittingChallenge = true;
    (component as any).isProcessingJoin = true;
    pendingResponses[0]();
    await staleResponse;

    expect(sentResponses).toBe(0);
    expect((component as any).isSubmittingChallenge).toBeTrue();
    expect((component as any).isProcessingJoin).toBeTrue();
    expect((component as any).joinSent).toBeFalse();

    await new Promise(resolve => setTimeout(resolve, 120));
  });

  it('terminalIssue_DropsUserOnlyAfterReconnectExhaustion', async () => {
    terminalIssue$.next('room.failedToReconnect');
    await Promise.resolve();

    expect(wsMock.disconnect).toHaveBeenCalled();
    expect(audioMock.cleanup).toHaveBeenCalled();
    expect(routerMock.navigate).toHaveBeenCalledWith(
      ['/'],
      { state: { message: 'room.failedToReconnect' } }
    );
  });
});
