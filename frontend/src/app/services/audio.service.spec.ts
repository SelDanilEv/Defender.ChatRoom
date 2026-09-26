import { TestBed } from '@angular/core/testing';

import { AudioService } from './audio.service';
import { PeerConnectionService } from './peer-connection.service';
import { SpeakingDetectorService } from './speaking-detector.service';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function createTrack(label: string): MediaStreamTrack {
  let state: MediaStreamTrackState = 'live';
  const track = {
    label,
    enabled: true,
    get readyState(): MediaStreamTrackState {
      return state;
    },
    stop: jasmine.createSpy(`${label}.stop`).and.callFake(() => {
      state = 'ended';
    }),
  } as unknown as MediaStreamTrack;
  return track;
}

function createStream(initialTracks: MediaStreamTrack[]): MediaStream {
  const tracks = [...initialTracks];
  return {
    getTracks: () => [...tracks],
    getAudioTracks: () => [...tracks],
    addTrack: jasmine.createSpy('addTrack').and.callFake((track: MediaStreamTrack) => {
      if (!tracks.includes(track)) tracks.push(track);
    }),
    removeTrack: jasmine.createSpy('removeTrack').and.callFake((track: MediaStreamTrack) => {
      const index = tracks.indexOf(track);
      if (index >= 0) tracks.splice(index, 1);
    }),
  } as unknown as MediaStream;
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];

  readonly source = {
    connect: jasmine.createSpy('source.connect'),
    disconnect: jasmine.createSpy('source.disconnect'),
  } as unknown as MediaStreamAudioSourceNode;
  readonly gain = {
    gain: { value: 1 },
    connect: jasmine.createSpy('gain.connect'),
    disconnect: jasmine.createSpy('gain.disconnect'),
  } as unknown as GainNode;
  readonly destination = {
    stream: createStream([createTrack('processed')]),
    disconnect: jasmine.createSpy('destination.disconnect'),
  } as unknown as MediaStreamAudioDestinationNode;
  readonly createMediaStreamSource = jasmine.createSpy('createMediaStreamSource').and.returnValue(this.source);
  readonly createGain = jasmine.createSpy('createGain').and.returnValue(this.gain);
  readonly createMediaStreamDestination = jasmine.createSpy('createMediaStreamDestination')
    .and.returnValue(this.destination);
  readonly resume = jasmine.createSpy('resume').and.callFake(async () => {
    this.state = 'running';
  });
  readonly close = jasmine.createSpy('close').and.callFake(async () => {
    this.state = 'closed';
  });
  readonly addEventListener = jasmine.createSpy('addEventListener');
  readonly removeEventListener = jasmine.createSpy('removeEventListener');
  state: AudioContextState = 'running';

  constructor(state: AudioContextState = 'running') {
    this.state = state;
    FakeAudioContext.instances.push(this);
  }
}

describe('AudioService', () => {
  let service: AudioService;
  let peerConnectionMock: { replaceLocalTrack: jasmine.Spy };
  let speakingDetectorMock: jasmine.SpyObj<SpeakingDetectorService>;
  let getUserMedia: jasmine.Spy;
  let originalGetUserMedia: MediaDevices['getUserMedia'];
  let originalAudioContext: typeof AudioContext | undefined;

  beforeEach(() => {
    peerConnectionMock = {
      replaceLocalTrack: jasmine.createSpy('replaceLocalTrack').and.resolveTo(),
    };
    speakingDetectorMock = jasmine.createSpyObj('SpeakingDetectorService', [
      'attach',
      'setMuted',
      'detach',
      'isSpeaking',
      'dispose',
      'useAudioContext',
    ]);
    TestBed.configureTestingModule({
      providers: [
        { provide: PeerConnectionService, useValue: peerConnectionMock },
        { provide: SpeakingDetectorService, useValue: speakingDetectorMock },
      ],
    });
    service = TestBed.inject(AudioService);

    FakeAudioContext.instances = [];
    originalAudioContext = (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext;
    (window as unknown as { AudioContext: typeof AudioContext }).AudioContext =
      FakeAudioContext as unknown as typeof AudioContext;
    originalGetUserMedia = navigator.mediaDevices.getUserMedia;
    getUserMedia = jasmine.createSpy('getUserMedia');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
  });

  afterEach(() => {
    service.cleanup();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: originalGetUserMedia },
    });
    (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext = originalAudioContext;
  });

  it('toggles mute by flipping local track enabled flag', () => {
    const track = { enabled: true, readyState: 'live' } as MediaStreamTrack;
    (service as any).localAudioTrack = track;

    service.toggleMute();
    expect(service.getIsMuted()).toBeTrue();
    expect(track.enabled).toBeFalse();

    service.toggleMute();
    expect(service.getIsMuted()).toBeFalse();
    expect(track.enabled).toBeTrue();
  });

  it('applies participant volume updates with 0..1 clamp', () => {
    const quietAudio = { volume: 0 } as HTMLAudioElement;
    const loudAudio = { volume: 0 } as HTMLAudioElement;
    service.setVolume(150);

    service.updateVolumeForParticipants([
      { audioElement: quietAudio },
      { audioElement: loudAudio },
      {},
    ]);

    expect(quietAudio.volume).toBe(1);
    expect(loudAudio.volume).toBe(1);
  });

  it('requestMicrophoneAccess_SetsGrantedOnlyAfterProcessedTrackReady', async () => {
    const rawTrack = createTrack('raw');
    const rawStream = createStream([rawTrack]);
    getUserMedia.and.resolveTo(rawStream);
    peerConnectionMock.replaceLocalTrack.and.callFake(async () => {
      expect(service.microphoneGranted$()).toBeFalse();
      expect(service.getLocalAudioTrack()?.label).toBe('processed');
    });

    const result = await service.requestMicrophoneAccess();

    expect(result).toBeTrue();
    expect(service.microphoneGranted$()).toBeTrue();
    expect(service.getLocalAudioTrack()?.label).toBe('processed');
    expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalledWith(
      rawTrack,
      jasmine.objectContaining({ label: 'processed' })
    );
  });

  it('requestMicrophoneAccess_ReplacesTrackOnAllExistingSenders', async () => {
    const rawTrack = createTrack('raw');
    const rawStream = createStream([rawTrack]);
    const replacement = deferred<void>();
    getUserMedia.and.resolveTo(rawStream);
    peerConnectionMock.replaceLocalTrack.and.returnValue(replacement.promise);

    const request = service.requestMicrophoneAccess();
    await Promise.resolve();
    await Promise.resolve();

    expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalled();
    expect(service.microphoneGranted$()).toBeFalse();

    let completed = false;
    void request.then(() => {
      completed = true;
    });
    await Promise.resolve();
    expect(completed).toBeFalse();

    replacement.resolve();
    await request;
    expect(service.microphoneGranted$()).toBeTrue();
  });

  it('requestMicrophoneAccess_KeepsRawSourceLiveAndExposesOnlyProcessedOutput', async () => {
    const rawTrack = createTrack('raw');
    const rawStream = createStream([rawTrack]);
    getUserMedia.and.resolveTo(rawStream);

    await service.requestMicrophoneAccess();

    const processedTrack = service.getLocalAudioTrack();
    const outboundStream = service.getLocalStream();
    expect(processedTrack).toBeDefined();
    expect(rawTrack.readyState).toBe('live');
    expect(rawTrack.stop).not.toHaveBeenCalled();
    expect(rawStream.getAudioTracks()).toEqual([rawTrack]);
    expect(outboundStream?.getAudioTracks()).toEqual([processedTrack as MediaStreamTrack]);
    expect(FakeAudioContext.instances[0].source.connect).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances[0].gain.connect).toHaveBeenCalledTimes(1);
    expect(processedTrack?.readyState).toBe('live');
  });

  it('rawMicrophoneTrackEnded_ClearsResourcesAndStopsProcessedTrack', async () => {
    const rawTrack = createTrack('raw');
    getUserMedia.and.resolveTo(createStream([rawTrack]));

    await service.requestMicrophoneAccess();

    const processedTrack = service.getLocalAudioTrack();
    const rawEnded = rawTrack.onended;
    expect(rawEnded).toEqual(jasmine.any(Function));

    rawEnded?.call(rawTrack, new Event('ended'));

    expect(service.microphoneGranted$()).toBeFalse();
    expect(service.getLocalStream()).toBeUndefined();
    expect(service.getLocalAudioTrack()).toBeUndefined();
    expect(rawTrack.stop).toHaveBeenCalledTimes(1);
    expect(processedTrack?.stop).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances[0].close).toHaveBeenCalledTimes(1);
  });

  it('requestMicrophoneAccess_IgnoresSupersededRequestCompletion', async () => {
    const firstRequest = deferred<MediaStream>();
    const secondRequest = deferred<MediaStream>();
    const firstRaw = createTrack('first-raw');
    const secondRaw = createTrack('second-raw');
    getUserMedia.and.returnValues(firstRequest.promise, secondRequest.promise);

    const first = service.requestMicrophoneAccess();
    service.cleanup();
    const second = service.requestMicrophoneAccess();
    secondRequest.resolve(createStream([secondRaw]));
    await second;

    firstRequest.resolve(createStream([firstRaw]));
    await first;

    const processedTrack = service.getLocalAudioTrack();
    expect(processedTrack?.label).toBe('processed');
    expect(service.getLocalAudioTrack()).not.toBe(firstRaw);
    expect(secondRaw.stop).not.toHaveBeenCalled();
    expect(firstRaw.stop).toHaveBeenCalledTimes(1);

    service.cleanup();
    expect(secondRaw.stop).toHaveBeenCalledTimes(1);
    expect(processedTrack?.readyState).toBe('ended');
  });

  it('suspendedAudioContext_ReportsFailureAfterBoundedResume', async () => {
    const rawTrack = createTrack('raw');
    getUserMedia.and.resolveTo(createStream([rawTrack]));
    const context = new FakeAudioContext('suspended');
    context.resume.and.rejectWith(new Error('resume failed'));
    spyOn(window, 'AudioContext').and.returnValue(context as unknown as AudioContext);

    const result = await service.requestMicrophoneAccess();

    expect(result).toBeFalse();
    expect(service.microphoneGranted$()).toBeFalse();
    expect(service.errorMessage$()).toBe('room.micUserInteraction');
    expect(context.resume).toHaveBeenCalled();
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(rawTrack.stop).toHaveBeenCalledTimes(1);
  });

  it('failedResumeAudioContext_InvalidatesPendingMicrophoneRequest', async () => {
    const capture = deferred<MediaStream>();
    const rawTrack = createTrack('raw');
    const context = new FakeAudioContext('suspended');
    const resume = deferred<void>();
    context.resume.and.returnValue(resume.promise);
    (service as any).audioContext = context;
    getUserMedia.and.returnValue(capture.promise);

    const request = service.requestMicrophoneAccess();
    await Promise.resolve();

    const resumeAttempt = service.resumeAudioContext();
    resume.reject(new Error('resume failed'));
    await resumeAttempt;

    capture.resolve(createStream([rawTrack]));
    const result = await request;

    expect(result).toBeFalse();
    expect(service.microphoneGranted$()).toBeFalse();
    expect(service.getLocalStream()).toBeUndefined();
    expect(rawTrack.stop).toHaveBeenCalledTimes(1);
  });

  it('setMicLevel_UpdatesExistingGainWithoutCreatingTrack', () => {
    const context = new FakeAudioContext('suspended');
    (service as any).audioContext = context;
    (service as any).gainNode = context.gain;

    service.setMicLevel(40);

    expect(context.gain.gain.value).toBe(0.4);
    expect(context.createMediaStreamDestination).not.toHaveBeenCalled();
  });

  it('cleanup_IsIdempotentAndStopsRawAndProcessedTracks', () => {
    const rawTrack = createTrack('raw');
    const processedTrack = createTrack('processed');
    const stream = createStream([processedTrack]);
    const context = new FakeAudioContext();
    (service as any).localStream = stream;
    (service as any).localAudioTrack = processedTrack;
    (service as any).rawCaptureTrack = rawTrack;
    (service as any).audioContext = context;
    (service as any).gainNode = context.gain;
    (service as any).mediaStreamSource = context.source;

    service.cleanup();
    service.cleanup();

    expect(rawTrack.stop).toHaveBeenCalledTimes(1);
    expect(processedTrack.stop).toHaveBeenCalledTimes(1);
    expect(context.source.disconnect).toHaveBeenCalledTimes(1);
    expect(context.gain.disconnect).toHaveBeenCalledTimes(1);
    expect(context.close).toHaveBeenCalledTimes(1);
    expect(service.microphoneGranted$()).toBeFalse();
  });
});
