import { TestBed } from '@angular/core/testing';

import { SpeakingDetectorService } from './speaking-detector.service';

const LOUD_BYTE_OFFSET = 90;
const POLL_INTERVAL_MS = 100;
const HOLD_MS = 300;

class FakeAnalyserNode {
  fftSize = 2048;
  level: 'loud' | 'quiet' = 'quiet';
  readonly getByteTimeDomainData = jasmine.createSpy('getByteTimeDomainData')
    .and.callFake((array: Uint8Array) => {
      const value = this.level === 'loud' ? 128 + LOUD_BYTE_OFFSET : 128;
      for (let i = 0; i < array.length; i++) {
        array[i] = i % 2 === 0 ? value : 128 - (value - 128);
      }
    });
}

class FakeSourceNode {
  readonly connect = jasmine.createSpy('source.connect');
  readonly disconnect = jasmine.createSpy('source.disconnect');
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static analysers: FakeAnalyserNode[] = [];
  static sources: FakeSourceNode[] = [];

  state: AudioContextState = 'running';
  readonly createMediaStreamSource = jasmine.createSpy('createMediaStreamSource').and.callFake(() => {
    const source = new FakeSourceNode();
    FakeAudioContext.sources.push(source);
    return source as unknown as MediaStreamAudioSourceNode;
  });
  readonly createAnalyser = jasmine.createSpy('createAnalyser').and.callFake(() => {
    const analyser = new FakeAnalyserNode();
    FakeAudioContext.analysers.push(analyser);
    return analyser as unknown as AnalyserNode;
  });
  readonly resume = jasmine.createSpy('resume').and.resolveTo();
  readonly close = jasmine.createSpy('close').and.callFake(async () => {
    this.state = 'closed';
  });

  constructor() {
    FakeAudioContext.instances.push(this);
  }
}

function createFakeStream(): MediaStream {
  return {} as unknown as MediaStream;
}

describe('SpeakingDetectorService', () => {
  let service: SpeakingDetectorService;
  let originalAudioContext: typeof AudioContext | undefined;

  beforeEach(() => {
    TestBed.configureTestingModule({});
    service = TestBed.inject(SpeakingDetectorService);

    FakeAudioContext.instances = [];
    FakeAudioContext.analysers = [];
    FakeAudioContext.sources = [];
    originalAudioContext = (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext;
    (window as unknown as { AudioContext: typeof AudioContext }).AudioContext =
      FakeAudioContext as unknown as typeof AudioContext;

    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(0));
  });

  afterEach(() => {
    service.dispose();
    jasmine.clock().uninstall();
    (window as unknown as { AudioContext?: typeof AudioContext }).AudioContext = originalAudioContext;
  });

  it('marks isSpeaking true once the RMS threshold is crossed', () => {
    service.attach('a', createFakeStream(), false);
    FakeAudioContext.analysers[0].level = 'loud';

    jasmine.clock().tick(POLL_INTERVAL_MS);

    expect(service.isSpeaking('a')()).toBeTrue();
  });

  it('holds isSpeaking true through a brief dip then clears it after the hold window', () => {
    service.attach('a', createFakeStream(), false);
    const analyser = FakeAudioContext.analysers[0];
    analyser.level = 'loud';

    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeTrue();

    analyser.level = 'quiet';
    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeTrue();

    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeTrue();

    jasmine.clock().tick(HOLD_MS);
    expect(service.isSpeaking('a')()).toBeFalse();
  });

  it('forces isSpeaking false while muted even with loud audio', () => {
    service.attach('a', createFakeStream(), true);
    FakeAudioContext.analysers[0].level = 'loud';

    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeFalse();

    service.setMuted('a', false);
    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeTrue();

    service.setMuted('a', true);
    expect(service.isSpeaking('a')()).toBeFalse();
  });

  it('disposes the analyser and resets isSpeaking on detach', () => {
    service.attach('a', createFakeStream(), false);
    const source = FakeAudioContext.sources[0];
    FakeAudioContext.analysers[0].level = 'loud';
    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeTrue();

    service.detach('a');

    expect(source.disconnect).toHaveBeenCalled();
    expect(service.isSpeaking('a')()).toBeFalse();
  });

  it('detach is a no-op for an id that was never attached', () => {
    expect(() => service.detach('missing')).not.toThrow();
    expect(service.isSpeaking('missing')()).toBeFalse();
  });

  it('cleans up all state on dispose without throwing, even when called twice', () => {
    service.attach('a', createFakeStream(), false);
    service.attach('b', createFakeStream(), false);

    expect(() => service.dispose()).not.toThrow();
    expect(() => service.dispose()).not.toThrow();

    expect(service.isSpeaking('a')()).toBeFalse();
    expect(service.isSpeaking('b')()).toBeFalse();

    FakeAudioContext.analysers.forEach(analyser => analyser.getByteTimeDomainData.calls.reset());
    jasmine.clock().tick(POLL_INTERVAL_MS * 5);
    FakeAudioContext.analysers.forEach(analyser => {
      expect(analyser.getByteTimeDomainData).not.toHaveBeenCalled();
    });
  });

  it('replaces the analyser cleanly when attach is called twice for the same id', () => {
    service.attach('a', createFakeStream(), false);
    const firstSource = FakeAudioContext.sources[0];
    const firstAnalyser = FakeAudioContext.analysers[0];
    firstAnalyser.level = 'loud';
    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeTrue();

    service.attach('a', createFakeStream(), false);

    expect(firstSource.disconnect).toHaveBeenCalled();
    expect(service.isSpeaking('a')()).toBeFalse();

    const secondAnalyser = FakeAudioContext.analysers[1];
    secondAnalyser.level = 'loud';
    jasmine.clock().tick(POLL_INTERVAL_MS);
    expect(service.isSpeaking('a')()).toBeTrue();

    expect(FakeAudioContext.sources.length).toBe(2);
  });

  it('never throws when the audio context fails to create nodes', () => {
    class ThrowingAudioContext extends FakeAudioContext {
      constructor() {
        super();
        this.createMediaStreamSource.and.throwError('boom');
      }
    }
    (window as unknown as { AudioContext: typeof AudioContext }).AudioContext =
      ThrowingAudioContext as unknown as typeof AudioContext;

    expect(() => service.attach('a', createFakeStream(), false)).not.toThrow();
    expect(service.isSpeaking('a')()).toBeFalse();
  });
});
