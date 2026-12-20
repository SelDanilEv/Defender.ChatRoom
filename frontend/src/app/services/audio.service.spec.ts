import { TestBed } from '@angular/core/testing';

import { SELF_PARTICIPANT_ID } from '../models/signaling';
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

function setNavigatorIdentity(userAgent: string, platform: string, maxTouchPoints: number): void {
  Object.defineProperties(navigator, {
    userAgent: { configurable: true, value: userAgent },
    platform: { configurable: true, value: platform },
    maxTouchPoints: { configurable: true, value: maxTouchPoints },
  });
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
  let originalNavigatorDescriptors: Map<string, PropertyDescriptor | undefined>;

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
    originalNavigatorDescriptors = new Map(
      ['userAgent', 'platform', 'maxTouchPoints'].map(property => [
        property,
        Object.getOwnPropertyDescriptor(navigator, property),
      ])
    );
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
    originalNavigatorDescriptors.forEach((descriptor, property) => {
      if (descriptor) Object.defineProperty(navigator, property, descriptor);
      else Reflect.deleteProperty(navigator, property);
    });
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

  it('iosCapture_UsesRawTrackWhenAudioContextConstructionFails', async () => {
    setNavigatorIdentity('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5);
    const rawTrack = createTrack('raw');
    const rawStream = createStream([rawTrack]);
    getUserMedia.and.resolveTo(rawStream);
    const audioContextConstructor = spyOn(window, 'AudioContext').and.callFake(() => {
      throw new Error('AudioContext unavailable');
    });
    speakingDetectorMock.attach.and.callFake(() => {
      throw new Error('Audio analysis unavailable');
    });

    const result = await service.requestMicrophoneAccess();

    expect(result).toBeTrue();
    expect(service.microphoneGranted$()).toBeTrue();
    expect(service.getLocalStream()).toBe(rawStream);
    expect(service.getLocalAudioTrack()).toBe(rawTrack);
    expect(audioContextConstructor).not.toHaveBeenCalled();
    expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalledOnceWith(rawTrack, rawTrack);
    expect(speakingDetectorMock.attach).toHaveBeenCalledTimes(1);
  });

  it('ipadOSDesktopMode_UsesRawTrackWithTouchNavigationIdentity', async () => {
    setNavigatorIdentity(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15',
      'MacIntel',
      5
    );
    const rawTrack = createTrack('raw');
    const rawStream = createStream([rawTrack]);
    getUserMedia.and.resolveTo(rawStream);

    const result = await service.requestMicrophoneAccess();

    expect(result).toBeTrue();
    expect(service.getLocalStream()).toBe(rawStream);
    expect(service.getLocalAudioTrack()).toBe(rawTrack);
    expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalledOnceWith(rawTrack, rawTrack);
  });

  it('androidCapture_UsesRawTrackWhenAudioContextIsSuspended', async () => {
    setNavigatorIdentity('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5);
    const rawTrack = createTrack('raw');
    const rawStream = createStream([rawTrack]);
    getUserMedia.and.resolveTo(rawStream);
    const suspendedContext = new FakeAudioContext('suspended');
    suspendedContext.resume.and.rejectWith(new Error('resume failed'));
    const audioContextConstructor = spyOn(window, 'AudioContext').and.returnValue(
      suspendedContext as unknown as AudioContext
    );

    const result = await service.requestMicrophoneAccess();

    expect(result).toBeTrue();
    expect(service.getLocalStream()).toBe(rawStream);
    expect(service.getLocalAudioTrack()).toBe(rawTrack);
    expect(audioContextConstructor).not.toHaveBeenCalled();
    expect(suspendedContext.resume).not.toHaveBeenCalled();
    expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalledOnceWith(rawTrack, rawTrack);
  });

  it('mobileTrack_MutesAndCleansUpRawOutgoingCaptureOnce', async () => {
    setNavigatorIdentity('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5);
    const rawTrack = createTrack('raw');
    getUserMedia.and.resolveTo(createStream([rawTrack]));

    const result = await service.requestMicrophoneAccess();
    service.toggleMute();

    expect(result).toBeTrue();
    expect(service.getLocalAudioTrack()).toBe(rawTrack);
    expect(rawTrack.enabled).toBeFalse();
    expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalledOnceWith(rawTrack, rawTrack);

    service.cleanup();
    service.cleanup();

    expect(rawTrack.stop).toHaveBeenCalledTimes(1);
    expect(rawTrack.readyState).toBe('ended');
    expect(service.getLocalAudioTrack()).toBeUndefined();
    expect(service.getLocalStream()).toBeUndefined();
    expect(service.microphoneGranted$()).toBeFalse();
    expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalledTimes(1);
    expect(speakingDetectorMock.detach).toHaveBeenCalledOnceWith(SELF_PARTICIPANT_ID);
  });

  it('rawTrackMuteAndUnmute_TogglesSuspendedSignalWithoutReleasingResources', async () => {
    setNavigatorIdentity('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5);
    const rawTrack = createTrack('raw');
    getUserMedia.and.resolveTo(createStream([rawTrack]));
    let endedEmitted = false;
    service.microphoneTrackEnded$.subscribe(() => { endedEmitted = true; });

    await service.requestMicrophoneAccess();
    expect(service.microphoneSuspended$()).toBeFalse();

    rawTrack.onmute?.call(rawTrack, new Event('mute'));

    expect(service.microphoneSuspended$()).toBeTrue();
    expect(service.microphoneGranted$()).toBeTrue();
    expect(service.getLocalAudioTrack()).toBe(rawTrack);
    expect(rawTrack.stop).not.toHaveBeenCalled();
    expect(endedEmitted).toBeFalse();

    rawTrack.onunmute?.call(rawTrack, new Event('unmute'));

    expect(service.microphoneSuspended$()).toBeFalse();
    expect(service.microphoneGranted$()).toBeTrue();
  });

  it('rawTrackEndedWhileSuspended_ClearsSuspendedSignal', async () => {
    setNavigatorIdentity('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5);
    const rawTrack = createTrack('raw');
    getUserMedia.and.resolveTo(createStream([rawTrack]));
    await service.requestMicrophoneAccess();
    rawTrack.onmute?.call(rawTrack, new Event('mute'));

    rawTrack.onended?.call(rawTrack, new Event('ended'));

    expect(service.microphoneSuspended$()).toBeFalse();
    expect(service.microphoneGranted$()).toBeFalse();
  });

  it('mobileTrackEnded_ReacquiresAgainstPreviousSenderWithMutePreserved', async () => {
    setNavigatorIdentity('Mozilla/5.0 (Linux; Android 15; Pixel 9)', 'Linux armv8l', 5);
    const previousTrack = createTrack('previous-raw');
    const previousStream = createStream([previousTrack]);
    const replacementTrack = createTrack('replacement-raw');
    const replacementStream = createStream([replacementTrack]);
    getUserMedia.and.returnValues(Promise.resolve(previousStream), Promise.resolve(replacementStream));
    let endedEvent: unknown;
    service.microphoneTrackEnded$.subscribe(event => { endedEvent = event; });
    peerConnectionMock.replaceLocalTrack.and.callFake(async (_previous: MediaStreamTrack, next: MediaStreamTrack) => {
      if (next === replacementTrack) expect(next.enabled).toBeFalse();
    });

    await service.requestMicrophoneAccess();
    service.toggleMute();
    const endedHandler = previousTrack.onended;
    Object.defineProperty(previousTrack, 'readyState', { configurable: true, value: 'ended' });
    endedHandler?.call(previousTrack, new Event('ended'));

    const recovered = await service.requestMicrophoneAccess();

    expect(recovered).toBeTrue();
    expect(peerConnectionMock.replaceLocalTrack.calls.allArgs()[1][0]).toBe(previousTrack);
    expect(peerConnectionMock.replaceLocalTrack.calls.allArgs()[1][1]).toBe(replacementTrack);
    expect(service.getIsMuted()).toBeTrue();
    expect(replacementTrack.enabled).toBeFalse();
    expect(service.getLocalStream()).toBe(previousStream);
    expect(previousStream.getAudioTracks()).toEqual([replacementTrack]);
    expect(endedEvent).toEqual({ track: previousTrack, recoverable: true });

    service.cleanup();
    expect(service.getLocalStream()).toBeUndefined();
    expect(replacementTrack.stop).toHaveBeenCalledTimes(1);
    expect(service.microphoneGranted$()).toBeFalse();
  });

  it('manualRecaptureAfterAudioResumeFailure_RetryUsesPreviousOutboundTrackAndMute', async () => {
    const previousRawTrack = createTrack('previous-raw');
    const replacementRawTrack = createTrack('replacement-raw');
    getUserMedia.and.returnValues(
      Promise.resolve(createStream([previousRawTrack])),
      Promise.reject(new Error('capture failed')),
      Promise.reject(new Error('fallback capture failed')),
      Promise.resolve(createStream([replacementRawTrack]))
    );

    await service.requestMicrophoneAccess();
    const previousOutboundTrack = service.getLocalAudioTrack();
    service.toggleMute();
    const context = service.getAudioContext() as unknown as FakeAudioContext;
    context.state = 'suspended';
    context.resume.and.rejectWith(new Error('resume failed'));
    await service.resumeAudioContext();

    expect(await service.requestMicrophoneAccess()).toBeFalse();
    expect(service.getIsMuted()).toBeTrue();

    const recovered = await service.requestMicrophoneAccess();
    const replacementOutboundTrack = service.getLocalAudioTrack();

    expect(recovered).toBeTrue();
    expect(peerConnectionMock.replaceLocalTrack.calls.allArgs()[1][0]).toBe(previousOutboundTrack);
    expect(peerConnectionMock.replaceLocalTrack.calls.allArgs()[1][1]).toBe(replacementOutboundTrack);
    expect(replacementOutboundTrack?.enabled).toBeFalse();
    expect(service.getIsMuted()).toBeTrue();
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
