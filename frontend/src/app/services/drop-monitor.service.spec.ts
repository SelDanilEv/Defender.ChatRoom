import { TestBed } from '@angular/core/testing';

import { DropMonitorService } from './drop-monitor.service';

describe('DropMonitorService', () => {
  let service: DropMonitorService;
  let onLine: boolean;
  let visibility: DocumentVisibilityState;
  let connection: { type: string } | undefined;

  beforeEach(() => {
    onLine = true;
    visibility = 'visible';
    connection = { type: 'wifi' };
    spyOnProperty(navigator, 'onLine', 'get').and.callFake(() => onLine);
    spyOnProperty(document, 'visibilityState', 'get').and.callFake(() => visibility);
    Object.defineProperty(navigator, 'connection', { configurable: true, get: () => connection });
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 0, 1));
    TestBed.configureTestingModule({});
    service = TestBed.inject(DropMonitorService);
  });

  afterEach(() => {
    service.end();
    jasmine.clock().uninstall();
    delete (navigator as unknown as Record<string, unknown>)['connection'];
  });

  it('quietDrop_ReportsCloseCodeAndDuration', () => {
    service.noteConnected();
    service.begin(1006);
    jasmine.clock().tick(12000);

    expect(service.snapshot()).toEqual({
      closeCode: 1006,
      downSeconds: 12,
      wentOffline: false,
      wasHidden: false,
      timerGapSeconds: 1,
      networkBefore: 'wifi',
      networkAfter: 'wifi',
    });
  });

  it('laterFailures_DoNotRestartTheMeasurement', () => {
    expect(service.begin()).toBeTrue();
    jasmine.clock().tick(5000);

    expect(service.begin(1011)).toBeFalse();

    expect(service.snapshot().downSeconds).toBe(5);
    expect(service.snapshot().closeCode).toBe(0);
  });

  it('lateCloseCode_IsRecordedOnce', () => {
    service.begin();
    service.recordCloseCode(1006);
    service.recordCloseCode(1011);

    expect(service.snapshot().closeCode).toBe(1006);
  });

  it('offlineEvent_IsRemembered', () => {
    service.begin();

    window.dispatchEvent(new Event('offline'));

    expect(service.snapshot().wentOffline).toBeTrue();
  });

  it('navigatorOffline_IsRememberedAfterComingBack', () => {
    onLine = false;
    service.begin();
    onLine = true;
    jasmine.clock().tick(1000);

    expect(service.snapshot().wentOffline).toBeTrue();
  });

  it('hiddenAtAnyTimeWhileDown_IsRemembered', () => {
    service.begin();
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));

    expect(service.snapshot().wasHidden).toBeTrue();
  });

  it('suspendedPage_ShowsAsATimerGap', () => {
    service.begin();
    jasmine.clock().tick(2000);
    jasmine.clock().mockDate(new Date(Date.now() + 20000));
    jasmine.clock().tick(1000);

    expect(service.snapshot().timerGapSeconds).toBe(21);
    expect(service.snapshot().downSeconds).toBe(23);
  });

  it('networkChange_ReportsTheTypeBeforeAndAfter', () => {
    service.noteConnected();
    connection = { type: 'cellular' };
    service.begin();

    expect(service.snapshot().networkBefore).toBe('wifi');
    expect(service.snapshot().networkAfter).toBe('cellular');
  });

  it('missingConnectionApi_ReportsUnknown', () => {
    connection = undefined;
    service.noteConnected();
    service.begin();

    expect(service.snapshot().networkBefore).toBe('unknown');
    expect(service.snapshot().networkAfter).toBe('unknown');
  });

  it('end_StopsListeningAndStartsAFreshMeasurementNextTime', () => {
    service.begin(1006);
    window.dispatchEvent(new Event('offline'));
    service.end();

    expect(service.begin()).toBeTrue();
    expect(service.snapshot()).toEqual(jasmine.objectContaining({ closeCode: 0, downSeconds: 0, wentOffline: false }));
  });
});
