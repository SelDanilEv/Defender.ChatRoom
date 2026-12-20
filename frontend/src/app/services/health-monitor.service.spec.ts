import { HealthMonitorService } from './health-monitor.service';
import { WebSocketService } from './websocket.service';
import { PeerConnectionService, Participant } from './peer-connection.service';
import { AudioService } from './audio.service';

describe('HealthMonitorService', () => {
  let webSocketMock: jasmine.SpyObj<WebSocketService>;
  let peerConnectionMock: jasmine.SpyObj<PeerConnectionService> & { requestRecovery: jasmine.Spy };
  let audioMock: {
    getLocalAudioTrack: jasmine.Spy;
    microphoneGranted$: () => boolean;
    microphoneSuspended$: () => boolean;
  };
  let service: HealthMonitorService;

  beforeEach(() => {
    webSocketMock = jasmine.createSpyObj<WebSocketService>('WebSocketService', ['getStatus']);
    webSocketMock.getStatus.and.returnValue('connected');

    peerConnectionMock = jasmine.createSpyObj('PeerConnectionService', [
      'getParticipants',
      'removeParticipant',
      'requestRecovery',
    ]) as jasmine.SpyObj<PeerConnectionService> & { requestRecovery: jasmine.Spy };
    peerConnectionMock.getParticipants.and.returnValue([]);

    audioMock = {
      getLocalAudioTrack: jasmine.createSpy('getLocalAudioTrack'),
      microphoneGranted$: () => true,
      microphoneSuspended$: () => false,
    };
    audioMock.getLocalAudioTrack.and.returnValue({ readyState: 'live' } as MediaStreamTrack);

    service = new HealthMonitorService(webSocketMock, peerConnectionMock, audioMock as unknown as AudioService);
  });

  afterEach(() => {
    service.stopMonitoring();
  });

  it('startMonitoring and stopMonitoring toggle active state', () => {
    service.startMonitoring();
    expect(service.isActive()).toBeTrue();

    service.stopMonitoring();
    expect(service.isActive()).toBeFalse();
  });

  it('sets local issue when websocket disconnects', () => {
    webSocketMock.getStatus.and.returnValue('disconnected');

    service.startMonitoring();

    expect(service.localIssue()).toBe('room.disconnected');
  });

  it('keeps monitoring while websocket reconnects', () => {
    webSocketMock.getStatus.and.returnValue('reconnecting');

    service.startMonitoring();

    expect(service.localIssue()).toBeNull();
  });

  it('sets local issue when microphone track is missing', () => {
    audioMock.getLocalAudioTrack.and.returnValue(undefined);

    service.startMonitoring();

    expect(service.localIssue()).toBe('room.micTrackEnded');
  });

  it('keeps user while microphone is interrupted and not granted', () => {
    audioMock.microphoneGranted$ = () => false;
    audioMock.getLocalAudioTrack.and.returnValue(undefined);

    service.startMonitoring();

    expect(service.localIssue()).toBeNull();
  });

  it('keeps user while microphone is suspended by the system', () => {
    audioMock.microphoneSuspended$ = () => true;
    audioMock.getLocalAudioTrack.and.returnValue(undefined);

    service.startMonitoring();

    expect(service.localIssue()).toBeNull();
  });

  it('healthCheck_DoesNotRemoveDisconnectedPeer', () => {
    const participant: Participant = {
      id: 'remote-1',
      name: 'Alice',
      muted: false,
      peerConnection: {
        connectionState: 'disconnected',
        iceConnectionState: 'disconnected',
      } as unknown as RTCPeerConnection,
    };
    peerConnectionMock.getParticipants.and.returnValue([participant]);

    service.startMonitoring();

    expect(peerConnectionMock.removeParticipant).not.toHaveBeenCalled();
    expect(peerConnectionMock.requestRecovery).not.toHaveBeenCalled();
  });

  it('healthCheck_RequestsRecoveryForFailedPeer', () => {
    const participant: Participant = {
      id: 'remote-1',
      name: 'Alice',
      muted: false,
      peerConnection: {
        connectionState: 'failed',
        iceConnectionState: 'failed',
      } as unknown as RTCPeerConnection,
    };
    peerConnectionMock.getParticipants.and.returnValue([participant]);
    const audioForPeerChecks = {
      getLocalAudioTrack: jasmine.createSpy('getLocalAudioTrack'),
      microphoneGranted$: () => false,
    } as AudioService & {
      getLocalAudioTrack: jasmine.Spy;
      microphoneGranted$: () => boolean;
    };
    audioForPeerChecks.getLocalAudioTrack.and.returnValue(undefined);
    service = new HealthMonitorService(webSocketMock, peerConnectionMock, audioForPeerChecks);

    service.startMonitoring();

    expect(peerConnectionMock.requestRecovery).toHaveBeenCalledWith('remote-1');
    expect(peerConnectionMock.removeParticipant).not.toHaveBeenCalled();
  });
});
