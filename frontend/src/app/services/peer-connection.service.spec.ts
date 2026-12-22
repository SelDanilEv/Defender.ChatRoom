import { TestBed } from '@angular/core/testing';

import { PeerConnectionService, Participant } from './peer-connection.service';
import { SpeakingDetectorService } from './speaking-detector.service';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  static createOfferFactory?: (peer: FakePeerConnection) => Promise<RTCSessionDescriptionInit>;

  readonly addIceCandidate = jasmine.createSpy('addIceCandidate').and.resolveTo();
  readonly createOffer = jasmine.createSpy('createOffer').and.callFake(
    () => FakePeerConnection.createOfferFactory?.(this) ?? Promise.resolve({ type: 'offer', sdp: 'offer-sdp' })
  );
  readonly createAnswer = jasmine.createSpy('createAnswer').and.resolveTo({ type: 'answer', sdp: 'answer-sdp' });
  readonly setLocalDescription = jasmine.createSpy('setLocalDescription').and.callFake(
    async (description: RTCSessionDescriptionInit) => {
      this.localDescription = description as RTCSessionDescription;
      this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    }
  );
  readonly setRemoteDescription = jasmine.createSpy('setRemoteDescription').and.callFake(
    async (description: RTCSessionDescriptionInit) => {
      this.remoteDescription = description as RTCSessionDescription;
      this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
    }
  );
  readonly restartIce = jasmine.createSpy('restartIce');
  readonly close = jasmine.createSpy('close').and.callFake(() => {
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
  });

  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState: RTCIceConnectionState = 'new';
  signalingState: RTCSignalingState = 'have-local-offer';
  remoteDescription: RTCSessionDescription | null = null;
  localDescription: RTCSessionDescription | null = null;
  ontrack: ((event: RTCTrackEvent) => void) | null = null;
  onicecandidate: ((event: RTCPeerConnectionIceEvent) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;

  constructor() {
    FakePeerConnection.instances.push(this);
  }

  addTrack(): RTCRtpSender {
    return {} as RTCRtpSender;
  }
}

function createLocalStream(): MediaStream {
  const track = {
    readyState: 'live',
    stop: jasmine.createSpy('stop'),
  } as unknown as MediaStreamTrack;
  return {
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 5; index++) {
    await Promise.resolve();
  }
}

describe('PeerConnectionService', () => {
  let service: PeerConnectionService;
  let speakingDetectorMock: jasmine.SpyObj<SpeakingDetectorService>;
  let originalPeerConnection: typeof RTCPeerConnection | undefined;

  beforeEach(() => {
    speakingDetectorMock = jasmine.createSpyObj<SpeakingDetectorService>('SpeakingDetectorService', [
      'attach',
      'setMuted',
      'detach',
      'isSpeaking',
      'dispose',
      'useAudioContext',
    ]);
    TestBed.configureTestingModule({
      providers: [{ provide: SpeakingDetectorService, useValue: speakingDetectorMock }],
    });
    service = TestBed.inject(PeerConnectionService);
    FakePeerConnection.instances = [];
    FakePeerConnection.createOfferFactory = undefined;
    originalPeerConnection = (window as unknown as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection;
    (window as unknown as { RTCPeerConnection: typeof RTCPeerConnection }).RTCPeerConnection =
      FakePeerConnection as unknown as typeof RTCPeerConnection;
    jasmine.clock().install();
  });

  afterEach(() => {
    service.cleanup();
    jasmine.clock().uninstall();
    (window as unknown as { RTCPeerConnection?: typeof RTCPeerConnection }).RTCPeerConnection = originalPeerConnection;
  });

  it('updates volume for participant audio elements', () => {
    const audio = document.createElement('audio');
    const participant: Participant = { id: 'remote-1', name: 'Alice', muted: false, audioElement: audio };
    (service as any).participants.set([participant]);

    service.updateVolume(60);

    expect(audio.volume).toBeCloseTo(0.6, 3);
  });

  it('removeParticipant_ClearsAudioElementSourceBeforeRemoval', () => {
    const audio = document.createElement('audio');
    const stream = new MediaStream();
    audio.srcObject = stream;
    spyOn(audio, 'pause');
    spyOn(audio, 'remove');
    (service as any).participants.set([{
      id: 'remote-1',
      name: 'Alice',
      muted: false,
      audioElement: audio,
      peerConnection: { close: jasmine.createSpy('close') },
    }]);

    service.removeParticipant('remote-1');

    expect(audio.pause).toHaveBeenCalled();
    expect(audio.srcObject).toBeNull();
    expect(audio.remove).toHaveBeenCalled();
  });

  it('replaceLocalTrack_AwaitsEveryMatchingSender', async () => {
    const previousTrack = { label: 'raw' } as MediaStreamTrack;
    const nextTrack = { label: 'processed' } as MediaStreamTrack;
    const firstReplacement = deferred<void>();
    const secondReplacement = deferred<void>();
    const firstSender = {
      track: previousTrack,
      replaceTrack: jasmine.createSpy('replaceTrack.first').and.returnValue(firstReplacement.promise),
    } as unknown as RTCRtpSender;
    const secondSender = {
      track: previousTrack,
      replaceTrack: jasmine.createSpy('replaceTrack.second').and.returnValue(secondReplacement.promise),
    } as unknown as RTCRtpSender;
    const unrelatedSender = {
      track: { label: 'other' } as MediaStreamTrack,
      replaceTrack: jasmine.createSpy('replaceTrack.unrelated').and.resolveTo(),
    } as unknown as RTCRtpSender;
    (service as any).participants.set([
      {
        id: 'remote-1',
        name: 'Alice',
        muted: false,
        peerConnection: {
          getSenders: () => [firstSender, secondSender, unrelatedSender],
          close: jasmine.createSpy('close'),
        },
      },
    ]);

    const replaceLocalTrack = (service as any).replaceLocalTrack as
      ((previous: MediaStreamTrack, next: MediaStreamTrack) => Promise<void>) | undefined;
    expect(typeof replaceLocalTrack).toBe('function');
    if (!replaceLocalTrack) return;

    const replacement = replaceLocalTrack.call(service, previousTrack, nextTrack);
    let completed = false;
    void replacement.then(() => {
      completed = true;
    });
    await Promise.resolve();

    expect(firstSender.replaceTrack).toHaveBeenCalledWith(nextTrack);
    expect(secondSender.replaceTrack).toHaveBeenCalledWith(nextTrack);
    expect(unrelatedSender.replaceTrack).not.toHaveBeenCalled();
    expect(completed).toBeFalse();

    firstReplacement.resolve();
    await Promise.resolve();
    expect(completed).toBeFalse();

    secondReplacement.resolve();
    await replacement;
    expect(completed).toBeTrue();
  });

  it('replaceLocalTrack_RollsBackSuccessfulSendersWhenLaterReplacementFails', async () => {
    const previousTrack = { label: 'raw' } as MediaStreamTrack;
    const nextTrack = { label: 'processed' } as MediaStreamTrack;
    const firstReplace = jasmine.createSpy('replaceTrack.first');
    const firstSender = {
      track: previousTrack,
      replaceTrack: firstReplace,
    } as unknown as RTCRtpSender & { track: MediaStreamTrack };
    firstReplace.and.callFake(async (track: MediaStreamTrack) => {
      firstSender.track = track;
    });
    const secondReplace = jasmine.createSpy('replaceTrack.second');
    const secondSender = {
      track: previousTrack,
      replaceTrack: secondReplace,
    } as unknown as RTCRtpSender & { track: MediaStreamTrack };
    secondReplace.and.callFake(async (track: MediaStreamTrack) => {
      if (track === nextTrack) throw new Error('second sender failed');
      secondSender.track = track;
    });
    (service as any).participants.set([
      {
        id: 'remote-1',
        name: 'Alice',
        muted: false,
        peerConnection: {
          getSenders: () => [firstSender, secondSender],
          close: jasmine.createSpy('peerConnection.close'),
        },
      },
    ]);

    await expectAsync(service.replaceLocalTrack(previousTrack, nextTrack))
      .toBeRejectedWithError('second sender failed');

    expect(firstReplace.calls.allArgs()).toEqual([[nextTrack], [previousTrack]]);
    expect(secondReplace.calls.allArgs()).toEqual([[nextTrack]]);
    expect(firstSender.track).toBe(previousTrack);
    expect(secondSender.track).toBe(previousTrack);
  });

  it('forwards parsed ice candidate to peer connection when participant exists', async () => {
    const addIceCandidate = jasmine.createSpy('addIceCandidate').and.resolveTo();
    const participant: Participant = {
      id: 'remote-1',
      name: 'Alice',
      muted: false,
      peerConnection: {
        signalingState: 'stable',
        connectionState: 'connected',
        remoteDescription: { type: 'offer', sdp: 'v=0' },
        addIceCandidate,
        close: jasmine.createSpy('close'),
      } as unknown as RTCPeerConnection,
    };
    (service as any).participants.set([participant]);

    await service.handleIce('remote-1', '{"candidate":"abc","sdpMid":"0","sdpMLineIndex":0}');

    expect(addIceCandidate).toHaveBeenCalled();
  });

  it('ignores malformed ice payloads', async () => {
    const addIceCandidate = jasmine.createSpy('addIceCandidate').and.resolveTo();
    const participant: Participant = {
      id: 'remote-1',
      name: 'Alice',
      muted: false,
      peerConnection: {
        signalingState: 'stable',
        connectionState: 'connected',
        addIceCandidate,
        close: jasmine.createSpy('close'),
      } as unknown as RTCPeerConnection,
    };
    (service as any).participants.set([participant]);

    await service.handleIce('remote-1', 'not-json');

    expect(addIceCandidate).not.toHaveBeenCalled();
  });

  it('handleIce_RejectsMalformedCandidatesAndCapsPendingQueueInArrivalOrder', async () => {
    const malformedCandidates = [
      'not-json',
      'null',
      '[]',
      '{}',
      '{"candidate":1}',
      '{"candidate":"   "}',
      '{"candidate":"candidate","sdpMLineIndex":"0"}',
    ];

    for (const candidate of malformedCandidates) {
      await service.handleIce('remote-1', candidate);
    }

    expect((service as any).iceQueues.has('remote-1')).toBeFalse();

    for (let index = 0; index < 80; index++) {
      await service.handleIce(
        'remote-1',
        JSON.stringify({ candidate: `candidate-${index}` })
      );
    }

    const queue = (service as any).iceQueues.get('remote-1') as Array<{ candidate: string }>;
    expect(queue.length).toBe(64);
    expect(queue.map(entry => JSON.parse(entry.candidate).candidate)).toEqual(
      Array.from({ length: 64 }, (_, index) => `candidate-${index}`)
    );

    service.removeParticipant('remote-1');

    expect((service as any).iceQueues.has('remote-1')).toBeFalse();
  });

  it('handleIce_PreservesCandidatesBeforePeerCreation_AndDrainsInArrivalOrder', async () => {
    const localStream = createLocalStream();
    const sendMessage = jasmine.createSpy('sendMessage');

    await service.handleIce('remote-1', '{"candidate":"first"}');
    await service.handleIce('remote-1', '{"candidate":"second"}');

    await service.createPeerConnection('remote-1', 'Alice', false, false, localStream, 80, sendMessage);
    const peer = FakePeerConnection.instances[0];
    peer.remoteDescription = { type: 'offer', sdp: 'v=0' } as RTCSessionDescription;

    await service.handleAnswer('remote-1', '{"type":"answer","sdp":"v=0"}');

    expect(peer.addIceCandidate.calls.allArgs()).toEqual([
      [{ candidate: 'first' }],
      [{ candidate: 'second' }],
    ]);
  });

  it('drainIceQueue_RetainsCandidateAfterTransientAddFailure', async () => {
    const localStream = createLocalStream();
    const sendMessage = jasmine.createSpy('sendMessage');
    const candidate = '{"candidate":"retry-me"}';

    await service.handleIce('remote-1', candidate);
    await service.createPeerConnection('remote-1', 'Alice', false, false, localStream, 80, sendMessage);
    const peer = FakePeerConnection.instances[0];
    peer.remoteDescription = { type: 'offer', sdp: 'v=0' } as RTCSessionDescription;
    peer.addIceCandidate.and.rejectWith(new Error('transient add failure'));

    await (service as any).drainIceQueue('remote-1', 1);

    const queueAfterFailure = (service as any).iceQueues.get('remote-1');
    expect(queueAfterFailure.length).toBe(1);
    expect(queueAfterFailure[0].candidate).toBe(candidate);
    expect(queueAfterFailure[0].retries).toBe(1);

    peer.addIceCandidate.and.resolveTo();
    await (service as any).drainIceQueue('remote-1', 1);

    expect((service as any).iceQueues.has('remote-1')).toBeFalse();
    expect(peer.addIceCandidate.calls.count()).toBe(2);
  });

  it('disconnectedPeer_RemainsDuringFiveSecondGrace', async () => {
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const peer = FakePeerConnection.instances[0];

    peer.connectionState = 'disconnected';
    peer.onconnectionstatechange?.();
    jasmine.clock().tick(4999);

    expect(service.getParticipants().map(participant => participant.id)).toEqual(['remote-1']);
    expect(peer.close).not.toHaveBeenCalled();

    jasmine.clock().tick(1);
    expect(service.getParticipants().map(participant => participant.id)).toEqual(['remote-1']);
  });

  it('failedPeer_UsesBoundedOneAndTwoSecondRecovery', async () => {
    const sendMessage = jasmine.createSpy('sendMessage');
    await service.createPeerConnection('remote-1', 'Alice', false, false, createLocalStream(), 80, sendMessage);
    const firstPeer = FakePeerConnection.instances[0];

    firstPeer.connectionState = 'failed';
    firstPeer.onconnectionstatechange?.();
    jasmine.clock().tick(999);
    expect(FakePeerConnection.instances.length).toBe(1);

    jasmine.clock().tick(1);
    await flushMicrotasks();
    expect(FakePeerConnection.instances.length).toBe(2);

    const secondPeer = FakePeerConnection.instances[1];
    secondPeer.connectionState = 'failed';
    secondPeer.onconnectionstatechange?.();
    jasmine.clock().tick(1999);
    expect(FakePeerConnection.instances.length).toBe(2);

    jasmine.clock().tick(1);
    await flushMicrotasks();
    expect(FakePeerConnection.instances.length).toBe(3);
  });

  it('failedPeer_RemovesAfterSecondRecoveryFailure', async () => {
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const firstPeer = FakePeerConnection.instances[0];

    firstPeer.connectionState = 'failed';
    firstPeer.onconnectionstatechange?.();
    jasmine.clock().tick(1000);
    await flushMicrotasks();
    const secondPeer = FakePeerConnection.instances[1];

    secondPeer.connectionState = 'failed';
    secondPeer.onconnectionstatechange?.();
    jasmine.clock().tick(2000);
    await flushMicrotasks();

    const thirdPeer = FakePeerConnection.instances[2];
    thirdPeer.connectionState = 'failed';
    thirdPeer.onconnectionstatechange?.();

    expect(service.getParticipants()).toEqual([]);
    expect(thirdPeer.close).toHaveBeenCalled();
    expect((service as any).iceQueues.has('remote-1')).toBeFalse();
  });

  it('stalePeerCallback_CannotMutateReplacement', async () => {
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const stalePeer = FakePeerConnection.instances[0];
    stalePeer.connectionState = 'disconnected';
    stalePeer.onconnectionstatechange?.();

    service.removeParticipant('remote-1');
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const replacement = FakePeerConnection.instances[1];

    jasmine.clock().tick(5000);
    stalePeer.connectionState = 'failed';
    stalePeer.onconnectionstatechange?.();

    expect(service.getParticipants().length).toBe(1);
    expect(service.getParticipants()[0].peerConnection).toBe(replacement as unknown as RTCPeerConnection);
  });

  it('staleHandleOfferFinally_DoesNotDeleteReplacementPendingOffer', async () => {
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const stalePeer = FakePeerConnection.instances[0];
    const remoteDescription = deferred<void>();
    stalePeer.setRemoteDescription.and.returnValue(remoteDescription.promise);

    const staleOffer = service.handleOffer(
      'remote-1',
      JSON.stringify({ type: 'offer', sdp: 'stale-offer' }),
      jasmine.createSpy('sendMessage')
    );
    await flushMicrotasks();
    expect(stalePeer.setRemoteDescription).toHaveBeenCalled();

    service.removeParticipant('remote-1');
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    (service as any).pendingOffers.set('remote-1', 'replacement-offer');

    remoteDescription.resolve();
    await staleOffer;

    expect((service as any).pendingOffers.get('remote-1')).toBe('replacement-offer');
  });

  it('staleHandleAnswerFinally_DoesNotDeleteReplacementPendingAnswer', async () => {
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const stalePeer = FakePeerConnection.instances[0];
    const remoteDescription = deferred<void>();
    stalePeer.setRemoteDescription.and.returnValue(remoteDescription.promise);

    const staleAnswer = service.handleAnswer(
      'remote-1',
      JSON.stringify({ type: 'answer', sdp: 'stale-answer' })
    );
    await flushMicrotasks();
    expect(stalePeer.setRemoteDescription).toHaveBeenCalled();

    service.removeParticipant('remote-1');
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    (service as any).pendingAnswers.set('remote-1', 'replacement-answer');

    remoteDescription.resolve();
    await staleAnswer;

    expect((service as any).pendingAnswers.get('remote-1')).toBe('replacement-answer');
  });

  it('removeParticipant_ClearsIceQueueAndRecoveryState', async () => {
    await service.handleIce('remote-1', '{"candidate":"queued"}');
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const peer = FakePeerConnection.instances[0];
    peer.connectionState = 'failed';
    peer.onconnectionstatechange?.();

    service.removeParticipant('remote-1');
    jasmine.clock().tick(10000);

    expect(service.getParticipants()).toEqual([]);
    expect((service as any).iceQueues.has('remote-1')).toBeFalse();
    expect(FakePeerConnection.instances.length).toBe(1);
  });

  it('recoveredResponder_SendsOffer', async () => {
    const sendMessage = jasmine.createSpy('sendMessage');
    await service.createPeerConnection('remote-1', 'Alice', false, false, createLocalStream(), 80, sendMessage);
    const firstPeer = FakePeerConnection.instances[0];

    firstPeer.connectionState = 'failed';
    firstPeer.onconnectionstatechange?.();
    jasmine.clock().tick(1000);
    await flushMicrotasks();

    expect(FakePeerConnection.instances[1].createOffer).toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      jasmine.objectContaining({ type: 'offer', toId: 'remote-1' })
    );
  });

  it('disconnectedPeer_UsesIceRestartBeforeRebuild', async () => {
    const sendMessage = jasmine.createSpy('sendMessage');
    await service.createPeerConnection('remote-1', 'Alice', false, false, createLocalStream(), 80, sendMessage);
    const peer = FakePeerConnection.instances[0];

    peer.connectionState = 'disconnected';
    peer.onconnectionstatechange?.();
    jasmine.clock().tick(5000);
    jasmine.clock().tick(1000);
    await flushMicrotasks();

    expect(peer.restartIce).toHaveBeenCalled();
    expect(peer.createOffer).toHaveBeenCalledWith({ iceRestart: true });
    expect(FakePeerConnection.instances.length).toBe(1);
  });

  it('connectedPeer_CancelsPendingRecoveryTimer', async () => {
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const peer = FakePeerConnection.instances[0];

    peer.connectionState = 'failed';
    peer.onconnectionstatechange?.();
    peer.connectionState = 'connected';
    peer.onconnectionstatechange?.();

    expect((service as any).recoveryTimers.has('remote-1')).toBeFalse();
    jasmine.clock().tick(10000);
    expect(FakePeerConnection.instances.length).toBe(1);
  });

  it('retainedIceCandidate_RetriesAutomatically', async () => {
    const candidate = '{"candidate":"retry-me"}';
    await service.handleIce('remote-1', candidate);
    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const peer = FakePeerConnection.instances[0];
    peer.remoteDescription = { type: 'offer', sdp: 'v=0' } as RTCSessionDescription;
    peer.addIceCandidate.and.rejectWith(new Error('temporary failure'));

    await (service as any).drainIceQueue('remote-1', 1);
    peer.addIceCandidate.and.resolveTo();
    jasmine.clock().tick(1000);
    await flushMicrotasks();

    expect(peer.addIceCandidate.calls.count()).toBe(2);
    expect((service as any).iceQueues.has('remote-1')).toBeFalse();
  });

  it('slowRecoveryCreation_RemainsSingleInFlight', async () => {
    let resolveOffer!: (offer: RTCSessionDescriptionInit) => void;
    const slowOffer = new Promise<RTCSessionDescriptionInit>((resolve) => {
      resolveOffer = resolve;
    });
    FakePeerConnection.createOfferFactory = () =>
      FakePeerConnection.instances.length === 2 ? slowOffer : Promise.resolve({ type: 'offer', sdp: 'offer-sdp' });

    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const firstPeer = FakePeerConnection.instances[0];

    firstPeer.connectionState = 'failed';
    firstPeer.onconnectionstatechange?.();
    jasmine.clock().tick(1000);
    await flushMicrotasks();
    const secondPeer = FakePeerConnection.instances[1];

    secondPeer.connectionState = 'failed';
    secondPeer.onconnectionstatechange?.();
    jasmine.clock().tick(10000);

    expect(FakePeerConnection.instances.length).toBe(2);

    resolveOffer({ type: 'offer', sdp: 'offer-sdp' });
    await flushMicrotasks();
    jasmine.clock().tick(2000);
    await flushMicrotasks();

    expect(FakePeerConnection.instances.length).toBe(3);
  });

  it('staleRecoveryCreateFailure_CannotRemoveReplacement', async () => {
    let rejectOffer!: (reason: Error) => void;
    const slowOffer = new Promise<RTCSessionDescriptionInit>((_, reject) => {
      rejectOffer = reject;
    });
    FakePeerConnection.createOfferFactory = () =>
      FakePeerConnection.instances.length === 2 ? slowOffer : Promise.resolve({ type: 'offer', sdp: 'offer-sdp' });

    await service.createPeerConnection(
      'remote-1',
      'Alice',
      false,
      false,
      createLocalStream(),
      80,
      jasmine.createSpy('sendMessage')
    );
    const firstPeer = FakePeerConnection.instances[0];

    firstPeer.connectionState = 'failed';
    firstPeer.onconnectionstatechange?.();
    jasmine.clock().tick(1000);
    await flushMicrotasks();

    service.removeParticipant('remote-1');
    const replacement = new FakePeerConnection();
    (service as any).peerGenerations.set('remote-1', 99);
    (service as any).participants.set([
      { id: 'remote-1', name: 'Alice', muted: false, peerConnection: replacement },
    ]);

    rejectOffer(new Error('stale create failure'));
    await flushMicrotasks();

    expect(service.getParticipants()).toHaveSize(1);
    expect(service.getParticipants()[0].peerConnection).toBe(replacement as unknown as RTCPeerConnection);
  });

  describe('session resume', () => {
    const fakePeer = (
      connectionState: RTCPeerConnectionState,
      iceConnectionState: RTCIceConnectionState,
      signalingState: RTCSignalingState,
      remoteSdp?: string
    ): FakePeerConnection => {
      const peer = new FakePeerConnection();
      peer.connectionState = connectionState;
      peer.iceConnectionState = iceConnectionState;
      peer.signalingState = signalingState;
      peer.remoteDescription = remoteSdp === undefined
        ? null
        : ({ type: 'answer', sdp: remoteSdp } as RTCSessionDescription);
      return peer;
    };
    const addPeer = (id: string, peer?: FakePeerConnection): void => {
      (service as any).participants.update((list: Participant[]) => [
        ...list,
        { id, name: id, muted: false, peerConnection: peer as unknown as RTCPeerConnection },
      ]);
    };
    const offerWith = (sdp: string): string => JSON.stringify({ type: 'offer', sdp });

    it('livePeer_RequiresConnectedIceAndStableSignaling', () => {
      addPeer('connected', fakePeer('connected', 'connected', 'stable'));
      addPeer('completed', fakePeer('connected', 'completed', 'stable'));
      addPeer('connecting', fakePeer('connecting', 'connected', 'stable'));
      addPeer('checking', fakePeer('connected', 'checking', 'stable'));
      addPeer('offering', fakePeer('connected', 'connected', 'have-local-offer'));
      addPeer('bare');

      expect(service.livePeerIds()).toEqual(['connected', 'completed']);
      expect(service.isLivePeer('connected')).toBeTrue();
      expect(service.isLivePeer('missing')).toBeFalse();
    });

    it('removeNonLivePeers_ClosesOnlyPeersThatAreNotLive', () => {
      const live = fakePeer('connected', 'connected', 'stable');
      const dead = fakePeer('disconnected', 'disconnected', 'stable');
      addPeer('live', live);
      addPeer('dead', dead);

      service.removeNonLivePeers();

      expect(live.close).not.toHaveBeenCalled();
      expect(dead.close).toHaveBeenCalled();
      expect(service.getParticipants().map(p => p.id)).toEqual(['live']);
    });

    it('offerFromNewPeer_IsDetectedByAChangedDtlsFingerprint', () => {
      addPeer('remote-1', fakePeer('connected', 'connected', 'stable', 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n'));

      expect(service.isOfferFromNewPeer('remote-1', offerWith('v=0\r\na=fingerprint:sha-256 CC:DD\r\n'))).toBeTrue();
      expect(service.isOfferFromNewPeer('remote-1', offerWith('v=0\r\na=fingerprint:sha-256 aa:bb\r\n'))).toBeFalse();
      expect(service.isOfferFromNewPeer('remote-1', offerWith('v=0\r\n'))).toBeFalse();
      expect(service.isOfferFromNewPeer('remote-1', 'not-json')).toBeFalse();
      expect(service.isOfferFromNewPeer('missing', offerWith('a=fingerprint:sha-256 CC:DD\r\n'))).toBeFalse();
    });

    describe('answer matching', () => {
      const sent: { type: string; sdp: string }[] = [];
      const createOfferingPeer = (): Promise<void> =>
        service.createPeerConnection('remote-1', 'Bob', false, true, createLocalStream(), 100, message => sent.push(message));
      const lastOfferId = (): string => JSON.parse(sent[sent.length - 1].sdp).offerId;
      const answerTo = (offerId: string): string => JSON.stringify({ type: 'answer', sdp: 'answer-sdp', offerId });

      beforeEach(() => {
        sent.length = 0;
      });

      it('answerToEarlierOffer_IsDroppedAndTheCurrentOneApplied', async () => {
        await createOfferingPeer();
        const earlierOfferId = lastOfferId();
        service.removeParticipant('remote-1');
        await createOfferingPeer();
        const current = FakePeerConnection.instances[FakePeerConnection.instances.length - 1];

        await service.handleAnswer('remote-1', answerTo(earlierOfferId));
        expect(current.setRemoteDescription).not.toHaveBeenCalled();

        await service.handleAnswer('remote-1', answerTo(lastOfferId()));
        expect(current.setRemoteDescription).toHaveBeenCalledTimes(1);
      });

      it('answer_EchoesTheIdOfItsOffer', async () => {
        await service.createPeerConnection('remote-1', 'Bob', false, false, createLocalStream(), 100, () => {});

        await service.handleOffer(
          'remote-1',
          JSON.stringify({ type: 'offer', sdp: 'v=0', offerId: 'offer-7' }),
          message => sent.push(message)
        );

        expect(JSON.parse(sent[0].sdp)).toEqual({ type: 'answer', sdp: 'answer-sdp', offerId: 'offer-7' });
      });
    });

    it('hasPendingLocalOffer_IsTrueWhileMyOfferIsUnanswered', () => {
      addPeer('waiting', fakePeer('new', 'new', 'have-local-offer'));
      addPeer('settled', fakePeer('connected', 'connected', 'stable'));

      expect(service.hasPendingLocalOffer('waiting')).toBeTrue();
      expect(service.hasPendingLocalOffer('settled')).toBeFalse();
      expect(service.hasPendingLocalOffer('missing')).toBeFalse();
    });

    it('hasPendingLocalOffer_IsTrueWhileMyOfferIsBeingCreated', () => {
      FakePeerConnection.createOfferFactory = () => new Promise<RTCSessionDescriptionInit>(() => {});
      void service.createPeerConnection('remote-1', 'Bob', false, true, createLocalStream(), 100, () => {});

      expect(service.hasPendingLocalOffer('remote-1')).toBeTrue();
    });

    it('offerForPeerWithoutRemoteDescription_IsTreatedAsSamePeer', () => {
      addPeer('remote-1', fakePeer('new', 'new', 'stable'));

      expect(service.isOfferFromNewPeer('remote-1', offerWith('a=fingerprint:sha-256 CC:DD\r\n'))).toBeFalse();
    });

    it('updateParticipantInfo_UpdatesNameAndMuteWithoutTouchingTheConnection', () => {
      const live = fakePeer('connected', 'connected', 'stable');
      addPeer('remote-1', live);

      service.updateParticipantInfo('remote-1', 'Robert', true);

      expect(service.getParticipants()[0].name).toBe('Robert');
      expect(service.getParticipants()[0].muted).toBeTrue();
      expect(speakingDetectorMock.setMuted).toHaveBeenCalledWith('remote-1', true);
      expect(live.close).not.toHaveBeenCalled();
    });

    it('removeParticipantDuringCreation_AllowsImmediateRecreation', async () => {
      FakePeerConnection.createOfferFactory = () => new Promise<RTCSessionDescriptionInit>(() => {});
      void service.createPeerConnection('remote-1', 'Bob', false, true, createLocalStream(), 100, () => {});

      service.removeParticipant('remote-1');
      void service.createPeerConnection('remote-1', 'Bob', false, false, createLocalStream(), 100, () => {});

      expect(service.getParticipants().map(p => p.id)).toEqual(['remote-1']);
    });
  });
});
