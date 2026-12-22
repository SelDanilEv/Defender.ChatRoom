import { TestBed } from '@angular/core/testing';
import { TranslateService } from '@ngx-translate/core';

import { SignalingHandlerService } from './signaling-handler.service';
import { WebSocketService } from './websocket.service';
import { PeerConnectionService } from './peer-connection.service';
import { RoomStateService } from './room-state.service';
import { AudioService } from './audio.service';
import { CryptoService } from './crypto.service';
import { DropMonitorService, type DropInfo } from './drop-monitor.service';
import { SIGNALING_PROTOCOL_VERSION } from '../models/signaling';

const dropInfo: DropInfo = {
  closeCode: 1006,
  downSeconds: 12,
  wentOffline: true,
  wasHidden: false,
  timerGapSeconds: 1,
  networkBefore: 'wifi',
  networkAfter: 'cellular',
};

describe('SignalingHandlerService', () => {
  let service: SignalingHandlerService;
  let wsMock: jasmine.SpyObj<WebSocketService>;
  let peerConnectionMock: jasmine.SpyObj<PeerConnectionService>;
  let roomStateMock: jasmine.SpyObj<RoomStateService>;
  let audioMock: AudioService;
  let cryptoMock: jasmine.SpyObj<CryptoService>;

  beforeEach(() => {
    wsMock = jasmine.createSpyObj<WebSocketService>('WebSocketService', [
      'sendMessage',
      'startHeartbeat',
      'setupActivityTracking',
    ]);

    peerConnectionMock = jasmine.createSpyObj<PeerConnectionService>('PeerConnectionService', [
      'getParticipants',
      'removeParticipant',
      'updateParticipantMute',
      'handleOffer',
      'handleAnswer',
      'handleIce',
      'cleanup',
      'removeNonLivePeers',
      'livePeerIds',
      'isLivePeer',
      'isOfferFromNewPeer',
      'hasPendingLocalOffer',
      'updateParticipantInfo',
    ]);
    peerConnectionMock.livePeerIds.and.returnValue([]);
    peerConnectionMock.getParticipants.and.returnValue([]);
    peerConnectionMock.handleOffer.and.resolveTo();
    peerConnectionMock.handleAnswer.and.resolveTo();
    peerConnectionMock.handleIce.and.resolveTo();

    roomStateMock = jasmine.createSpyObj<RoomStateService>('RoomStateService', [
      'setSelfId',
      'getSelfId',
      'setPendingChallenge',
      'setAwaitingChallenge',
    ]);
    roomStateMock.getSelfId.and.returnValue('self');

    audioMock = {
      microphoneGranted$: (() => true) as AudioService['microphoneGranted$'],
    } as AudioService;

    cryptoMock = jasmine.createSpyObj<CryptoService>('CryptoService', ['sha256']);
    cryptoMock.sha256.and.resolveTo('hash');

    TestBed.configureTestingModule({
      providers: [
        SignalingHandlerService,
        { provide: TranslateService, useValue: { instant: (value: string) => value } },
        { provide: WebSocketService, useValue: wsMock },
        { provide: PeerConnectionService, useValue: peerConnectionMock },
        { provide: RoomStateService, useValue: roomStateMock },
        { provide: AudioService, useValue: audioMock },
        { provide: CryptoService, useValue: cryptoMock },
        { provide: DropMonitorService, useValue: { snapshot: () => dropInfo } },
      ],
    });

    service = TestBed.inject(SignalingHandlerService);
  });

  it('creates peers for other participants when joined arrives', async () => {
    const onCreatePeer = jasmine.createSpy('onCreatePeer').and.resolveTo(true);

    await service.handleMessage(
      {
        type: 'joined',
        selfId: 'self',
        participants: [
          { id: 'self', name: 'Me', muted: false },
          { id: 'remote-1', name: 'Alice', muted: false },
          { id: 'remote-2', name: 'Bob', muted: true },
        ],
      },
      { onCreatePeer, onCleanup: () => {} }
    );

    expect(onCreatePeer).toHaveBeenCalledTimes(2);
    expect(onCreatePeer).toHaveBeenCalledWith('remote-1', 'Alice', false, false);
    expect(onCreatePeer).toHaveBeenCalledWith('remote-2', 'Bob', true, false);
  });

  it('forwards ice to PeerConnectionService even when peer is not created yet', async () => {
    peerConnectionMock.getParticipants.and.returnValue([]);

    await service.handleMessage(
      { type: 'ice', fromId: 'remote-1', candidate: '{"candidate":"abc"}' },
      { onCreatePeer: async () => true, onCleanup: () => {} }
    );

    expect(peerConnectionMock.handleIce).toHaveBeenCalledWith('remote-1', '{"candidate":"abc"}');
  });

  it('forwards answer to PeerConnectionService even when peer is not created yet', async () => {
    peerConnectionMock.getParticipants.and.returnValue([]);

    await service.handleMessage(
      { type: 'answer', fromId: 'remote-1', sdp: '{"type":"answer","sdp":"v=0"}' },
      { onCreatePeer: async () => true, onCleanup: () => {} }
    );

    expect(peerConnectionMock.handleAnswer).toHaveBeenCalledWith(
      'remote-1',
      '{"type":"answer","sdp":"v=0"}'
    );
  });

  it('handles multi-user joined payload and only creates missing peers', async () => {
    const knownParticipants = [{ id: 'remote-2', peerConnection: {} as RTCPeerConnection }] as any[];
    peerConnectionMock.getParticipants.and.callFake(() => knownParticipants);
    const onCreatePeer = jasmine.createSpy('onCreatePeer').and.resolveTo(true);

    await service.handleMessage(
      {
        type: 'joined',
        selfId: 'self',
        participants: [
          { id: 'self', name: 'Me', muted: false },
          { id: 'remote-1', name: 'Alice', muted: false },
          { id: 'remote-2', name: 'Bob', muted: false },
          { id: 'remote-3', name: 'Carol', muted: true },
        ],
      },
      { onCreatePeer, onCleanup: () => {} }
    );

    expect(onCreatePeer).toHaveBeenCalledTimes(2);
    expect(onCreatePeer).toHaveBeenCalledWith('remote-1', 'Alice', false, false);
    expect(onCreatePeer).toHaveBeenCalledWith('remote-3', 'Carol', true, false);
  });

  it('processes signaling from multiple users in sequence', async () => {
    const onCreatePeer = jasmine.createSpy('onCreatePeer').and.resolveTo(true);
    peerConnectionMock.getParticipants.and.callFake(() =>
      [
        { id: 'remote-1', peerConnection: { signalingState: 'stable' } as RTCPeerConnection },
        { id: 'remote-2', peerConnection: { signalingState: 'stable' } as RTCPeerConnection },
      ] as any[]
    );

    await service.handleMessage(
      { type: 'offer', fromId: 'remote-1', name: 'Alice', muted: false, sdp: '{"type":"offer","sdp":"v=0"}' },
      { onCreatePeer, onCleanup: () => {} }
    );
    await service.handleMessage(
      { type: 'offer', fromId: 'remote-2', name: 'Bob', muted: true, sdp: '{"type":"offer","sdp":"v=0"}' },
      { onCreatePeer, onCleanup: () => {} }
    );
    await service.handleMessage(
      { type: 'answer', fromId: 'remote-1', sdp: '{"type":"answer","sdp":"v=0"}' },
      { onCreatePeer, onCleanup: () => {} }
    );
    await service.handleMessage(
      { type: 'ice', fromId: 'remote-2', candidate: '{"candidate":"abc"}' },
      { onCreatePeer, onCleanup: () => {} }
    );

    expect(onCreatePeer).not.toHaveBeenCalled();
    expect(peerConnectionMock.handleOffer).toHaveBeenCalledTimes(2);
    expect(peerConnectionMock.handleAnswer).toHaveBeenCalledWith(
      'remote-1',
      '{"type":"answer","sdp":"v=0"}'
    );
    expect(peerConnectionMock.handleIce).toHaveBeenCalledWith('remote-2', '{"candidate":"abc"}');
  });

  it('joinErrorClientOutdated_CleansUpAndRequestsReload', async () => {
    const onCleanup = jasmine.createSpy('onCleanup');

    const outcome = await service.handleMessage(
      { type: 'join-error', code: 'client-outdated', message: 'The app was updated.' },
      { onCreatePeer: jasmine.createSpy('onCreatePeer'), onCleanup }
    );

    expect(onCleanup).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ action: 'reload' });
  });

  it('joinErrorWithoutCode_NavigatesHomeWithServerMessage', async () => {
    const outcome = await service.handleMessage(
      { type: 'join-error', message: 'Invalid passphrase' },
      { onCreatePeer: jasmine.createSpy('onCreatePeer'), onCleanup: jasmine.createSpy('onCleanup') }
    );

    expect(outcome).toEqual({ action: 'navigate', path: '/', state: { message: 'Invalid passphrase' }, delayMs: 2000 });
  });

  it('sendJoin_IncludesSignalingProtocolVersion', () => {
    service.sendJoin('Alice', true);

    expect(wsMock.sendMessage).toHaveBeenCalledWith({
      type: 'join',
      name: 'Alice',
      muted: true,
      protocol: SIGNALING_PROTOCOL_VERSION,
    });
  });

  it('sendJoinResponse_IncludesSignalingProtocolVersion', async () => {
    await service.sendJoinResponse('Alice', false, 'secret', 'challenge');

    expect(wsMock.sendMessage).toHaveBeenCalledWith(jasmine.objectContaining({
      type: 'join-response',
      protocol: SIGNALING_PROTOCOL_VERSION,
    }));
  });

  it('delayedChallengeResponse_DoesNotSendAfterSessionChanges', async () => {
    let resolveResponseHash!: (value: string) => void;
    cryptoMock.sha256.and.callFake(input => {
      if (input === 'secret') return Promise.resolve('passphrase-hash');
      return new Promise<string>(resolve => {
        resolveResponseHash = resolve;
      });
    });

    const response = service.sendJoinResponse(
      'Alice',
      false,
      'secret',
      'fresh-challenge',
      () => false
    );
    await Promise.resolve();
    resolveResponseHash('response-hash');

    expect(await response).toBeFalse();
    expect(wsMock.sendMessage).not.toHaveBeenCalled();
  });

  describe('session resume', () => {
    let onCreatePeer: jasmine.Spy;
    let deps: { onCreatePeer: jasmine.Spy; onCleanup: () => void };
    const peer = (id: string, name = id, muted = false) => ({ id, name, muted });
    const lastSent = (): Record<string, unknown> =>
      wsMock.sendMessage.calls.mostRecent().args[0] as Record<string, unknown>;

    beforeEach(() => {
      onCreatePeer = jasmine.createSpy('onCreatePeer').and.resolveTo(true);
      deps = { onCreatePeer, onCleanup: () => {} };
    });

    it('protocolVersion_IsFour', () => {
      expect(SIGNALING_PROTOCOL_VERSION).toBe(4);
    });

    it('firstJoin_CarriesNoResumeFields', async () => {
      service.sendJoin('Alice', false);
      expect(Object.keys(lastSent())).toEqual(['type', 'name', 'muted', 'protocol']);

      await service.sendJoinResponse('Alice', false, 'secret', 'challenge');
      expect(Object.keys(lastSent())).toEqual(['type', 'name', 'muted', 'protocol', 'response']);
      expect(peerConnectionMock.removeNonLivePeers).not.toHaveBeenCalled();
    });

    it('resumeJoin_RemovesNonLivePeersBeforeSendingLivePeersAndDropInfo', async () => {
      const order: string[] = [];
      peerConnectionMock.removeNonLivePeers.and.callFake(() => { order.push('remove'); });
      wsMock.sendMessage.and.callFake(() => { order.push('send'); });
      peerConnectionMock.livePeerIds.and.returnValue(['remote-1']);

      service.beginResume();
      expect(order).toEqual(['remove']);

      service.sendJoin('Alice', false);
      expect(order).toEqual(['remove', 'remove', 'send']);
      expect(lastSent()).toEqual(jasmine.objectContaining({
        type: 'join', resume: true, livePeers: ['remote-1'], dropInfo,
      }));

      await service.sendJoinResponse('Alice', false, 'secret', 'challenge');
      expect(lastSent()).toEqual(jasmine.objectContaining({
        type: 'join-response', resume: true, livePeers: ['remote-1'], dropInfo,
      }));
    });

    it('endResume_MakesTheNextJoinOrdinary', () => {
      service.beginResume();
      service.endResume();

      service.sendJoin('Alice', false);

      expect(lastSent()['resume']).toBeUndefined();
    });

    it('joinedResumed_KeepsPeersRefreshesMuteRemovesAbsentAndCreatesMissing', async () => {
      peerConnectionMock.getParticipants.and.returnValue([peer('kept'), peer('gone')]);
      service.beginResume();

      await service.handleMessage({
        type: 'joined',
        selfId: 'self',
        resumed: true,
        participants: [peer('self'), peer('kept', 'Kept', true), peer('new', 'New')],
      }, deps);

      expect(peerConnectionMock.cleanup).not.toHaveBeenCalled();
      expect(peerConnectionMock.removeParticipant).toHaveBeenCalledOnceWith('gone');
      expect(peerConnectionMock.updateParticipantMute).toHaveBeenCalledOnceWith('kept', true);
      expect(onCreatePeer).toHaveBeenCalledOnceWith('new', 'New', false, false);
    });

    it('joinedNotResumedAfterResumeAttempt_RemovesAllPeersThenCreatesThem', async () => {
      let peers = [peer('remote-1')];
      peerConnectionMock.getParticipants.and.callFake(() => peers);
      peerConnectionMock.cleanup.and.callFake(() => { peers = []; });
      service.beginResume();

      await service.handleMessage({
        type: 'joined', selfId: 'self', resumed: false, participants: [peer('remote-1')],
      }, deps);

      expect(peerConnectionMock.cleanup).toHaveBeenCalledTimes(1);
      expect(onCreatePeer).toHaveBeenCalledOnceWith('remote-1', 'remote-1', false, false);
      service.sendJoin('Alice', false);
      expect(lastSent()['resume']).toBeUndefined();
    });

    it('joinedOfOrdinaryJoin_DoesNotRemovePeers', async () => {
      peerConnectionMock.getParticipants.and.returnValue([peer('remote-1')]);

      await service.handleMessage({
        type: 'joined', selfId: 'self', resumed: false, participants: [],
      }, deps);

      expect(peerConnectionMock.cleanup).not.toHaveBeenCalled();
      expect(peerConnectionMock.removeParticipant).not.toHaveBeenCalled();
    });

    const resumedMessage = (id: string, livePeers: string[]) =>
      ({ type: 'participant-resumed', id, name: 'Bob', muted: true, livePeers });

    it('participantResumed_ListedAndLive_IsKeptWithoutToast', async () => {
      peerConnectionMock.getParticipants.and.returnValue([peer('zed')]);
      peerConnectionMock.isLivePeer.and.returnValue(true);

      const outcome = await service.handleMessage(resumedMessage('zed', ['self']), deps);

      expect(outcome).toEqual({ action: 'none' });
      expect(peerConnectionMock.updateParticipantInfo).toHaveBeenCalledOnceWith('zed', 'Bob', true);
      expect(peerConnectionMock.removeParticipant).not.toHaveBeenCalled();
      expect(onCreatePeer).not.toHaveBeenCalled();
    });

    it('participantResumed_ListedButNotLive_IsRecreatedAndIOffer', async () => {
      roomStateMock.getSelfId.and.returnValue('m');
      peerConnectionMock.getParticipants.and.returnValue([peer('a')]);
      peerConnectionMock.isLivePeer.and.returnValue(false);

      const outcome = await service.handleMessage(resumedMessage('a', ['m']), deps);

      expect(outcome).toEqual({ action: 'none' });
      expect(peerConnectionMock.removeParticipant).toHaveBeenCalledOnceWith('a');
      expect(onCreatePeer).toHaveBeenCalledOnceWith('a', 'Bob', true, true);
    });

    it('participantResumed_NotListed_IsRecreatedAndTheLowerIdOffers', async () => {
      roomStateMock.getSelfId.and.returnValue('m');
      peerConnectionMock.getParticipants.and.returnValue([peer('a'), peer('z')]);
      peerConnectionMock.isLivePeer.and.returnValue(true);

      await service.handleMessage(resumedMessage('a', []), deps);
      expect(onCreatePeer).toHaveBeenCalledWith('a', 'Bob', true, false);
      await service.handleMessage(resumedMessage('z', ['other']), deps);
      expect(onCreatePeer).toHaveBeenCalledWith('z', 'Bob', true, true);
      expect(peerConnectionMock.removeParticipant.calls.allArgs()).toEqual([['a'], ['z']]);
    });

    it('participantResumed_UnknownPeer_IsCreated', async () => {
      const outcome = await service.handleMessage(resumedMessage('zed', []), deps);

      expect(outcome).toEqual({ action: 'none' });
      expect(onCreatePeer).toHaveBeenCalledOnceWith('zed', 'Bob', true, true);
    });

    it('offerFromNewPeer_RecreatesThePeerAndAnswersIt', async () => {
      let peers: any[] = [{ ...peer('remote-1', 'Bob', true), peerConnection: { signalingState: 'stable' } }];
      peerConnectionMock.getParticipants.and.callFake(() => peers);
      peerConnectionMock.removeParticipant.and.callFake(() => { peers = []; });
      peerConnectionMock.isOfferFromNewPeer.and.returnValue(true);
      onCreatePeer.and.callFake(async () => {
        peers = [{ ...peer('remote-1'), peerConnection: { signalingState: 'stable' } }];
        return true;
      });

      await service.handleMessage({ type: 'offer', fromId: 'remote-1', sdp: 'new-sdp' }, deps);

      expect(peerConnectionMock.removeParticipant).toHaveBeenCalledOnceWith('remote-1');
      expect(onCreatePeer).toHaveBeenCalledOnceWith('remote-1', 'Bob', true, false);
      expect(peerConnectionMock.handleOffer).toHaveBeenCalledOnceWith('remote-1', 'new-sdp', jasmine.any(Function));
    });

    describe('crossing offers', () => {
      const receiveOfferFrom = (fromId: string): Promise<unknown> => {
        peerConnectionMock.hasPendingLocalOffer.and.returnValue(true);
        peerConnectionMock.getParticipants.and.returnValue([
          { id: fromId, name: 'Alice', muted: false, peerConnection: { signalingState: 'have-local-offer' } } as any,
        ]);
        return service.handleMessage(
          { type: 'offer', fromId, sdp: 'sdp' },
          { onCreatePeer: async () => true, onCleanup: () => {} }
        );
      };

      it('higherRemoteId_IsIgnoredSoMyOfferWins', async () => {
        await receiveOfferFrom('zeta');

        expect(peerConnectionMock.handleOffer).not.toHaveBeenCalled();
      });

      it('lowerRemoteId_IsAnswered', async () => {
        await receiveOfferFrom('alpha');

        expect(peerConnectionMock.handleOffer).toHaveBeenCalledTimes(1);
      });
    });

    it('offerFromSamePeer_IsAnsweredByTheExistingPeer', async () => {
      peerConnectionMock.getParticipants.and.returnValue(
        [{ ...peer('remote-1'), peerConnection: { signalingState: 'stable' } as RTCPeerConnection }]
      );
      peerConnectionMock.isOfferFromNewPeer.and.returnValue(false);

      await service.handleMessage({ type: 'offer', fromId: 'remote-1', sdp: 'sdp' }, deps);

      expect(peerConnectionMock.removeParticipant).not.toHaveBeenCalled();
      expect(onCreatePeer).not.toHaveBeenCalled();
      expect(peerConnectionMock.handleOffer).toHaveBeenCalledTimes(1);
    });
  });
});
