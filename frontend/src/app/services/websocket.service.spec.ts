import { TestBed } from '@angular/core/testing';
import { Subscription } from 'rxjs';

import { DropMonitorService } from './drop-monitor.service';
import { WebSocketService } from './websocket.service';

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  sentMessages: string[] = [];
  closeArgs: Array<number | string | undefined> = [];
  throwOnSend = false;

  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(payload: string): void {
    if (this.throwOnSend) throw new Error('send failed');
    this.sentMessages.push(payload);
  }

  close(code?: number, reason?: string): void {
    this.readyState = MockWebSocket.CLOSED;
    this.closeArgs = [code, reason];
    this.onclose?.({ code: code ?? 1000 } as CloseEvent);
  }

  emitStaleClose(code = 1006, reason = 'stale'): void {
    this.onclose?.({ code, reason } as CloseEvent);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe('WebSocketService', () => {
  let service: WebSocketService;
  let originalWebSocket: typeof WebSocket;
  let terminalIssues: string[];
  let terminalIssueSubscription: Subscription;

  beforeEach(() => {
    originalWebSocket = window.WebSocket;
    (window as unknown as { WebSocket: typeof WebSocket }).WebSocket = MockWebSocket as unknown as typeof WebSocket;
    MockWebSocket.instances = [];

    TestBed.configureTestingModule({});
    service = TestBed.inject(WebSocketService);
    terminalIssues = [];
    terminalIssueSubscription = (service as any).terminalIssue$.subscribe((issue: string) => terminalIssues.push(issue));
    jasmine.clock().install();
  });

  afterEach(() => {
    service.disconnect();
    terminalIssueSubscription.unsubscribe();
    jasmine.clock().uninstall();
    (window as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
  });

  it('updates status to connected after socket opens', () => {
    service.connect('client-1');
    expect(service.getStatus()).toBe('connecting');

    const socket = MockWebSocket.instances[0];
    socket.open();

    expect(service.getStatus()).toBe('connected');
    expect(service.isConnected()).toBeTrue();
  });

  it('responds with pong when ping is received', () => {
    service.connect('client-1');
    const socket = MockWebSocket.instances[0];
    socket.open();

    socket.receive('ping');

    expect(socket.sentMessages).toContain('pong');
  });

  it('queues messages before connect and flushes after open', () => {
    service.sendMessage({ type: 'join', name: 'Alice' });
    expect((service as any).messageQueue.length).toBe(1);

    service.connect('client-1');
    const socket = MockWebSocket.instances[0];
    socket.open();

    expect(socket.sentMessages).toContain(JSON.stringify({ type: 'join', name: 'Alice' }));
    expect((service as any).messageQueue.length).toBe(0);
  });

  it('unexpectedClose_SchedulesOneAndTwoSecondReconnects', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    first.close(1006, 'network');

    jasmine.clock().tick(999);
    expect(MockWebSocket.instances.length).toBe(1);

    jasmine.clock().tick(1);
    expect(MockWebSocket.instances.length).toBe(2);
    expect(service.getReconnectAttempts()).toBe(1);

    MockWebSocket.instances[1].close(1006, 'network');
    jasmine.clock().tick(1999);
    expect(MockWebSocket.instances.length).toBe(2);

    jasmine.clock().tick(1);
    expect(MockWebSocket.instances.length).toBe(3);
    expect(service.getReconnectAttempts()).toBe(2);
  });

  const dropJoinedSocket = (): void => {
    service.connect('client-1');
    MockWebSocket.instances[0].open();
    service.acknowledgeRejoin();
    MockWebSocket.instances[0].close(1006, 'network');
  };

  const expectSessionStoppedAsReplaced = (socketCount: number): void => {
    jasmine.clock().tick(60000);

    expect(MockWebSocket.instances.length).toBe(socketCount);
    expect(service.getStatus()).toBe('disconnected');
    expect(terminalIssues).toEqual(['room.openedInAnotherTab']);
    expect((service as any).ws).toBeUndefined();
  };

  it('replacedCloseAfterJoin_NeverReconnects', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    service.startHeartbeat();

    first.close(4001, 'Replaced by new connection');

    expectSessionStoppedAsReplaced(1);
    expect((service as any).heartbeatInterval).toBeUndefined();
    expect((service as any).messageQueue).toEqual([]);
  });

  it('replacedCloseBeforeFirstJoin_NeverReconnects', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();

    first.close(4001, 'Replaced by new connection');

    expectSessionStoppedAsReplaced(1);
  });

  it('replacedCloseWhileRejoining_NeverReconnects', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    first.close(1006, 'network');
    jasmine.clock().tick(1000);
    const replacement = MockWebSocket.instances[1];
    replacement.open();

    replacement.close(4001, 'Replaced by new connection');

    expectSessionStoppedAsReplaced(2);
  });

  it('normalServerClose_StillReconnects', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();

    first.close(1000, 'Inactivity');
    jasmine.clock().tick(1000);

    expect(MockWebSocket.instances.length).toBe(2);
    expect(terminalIssues).toEqual([]);
  });

  it('reconnectOpen_WaitsForRejoinAcknowledgement', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    first.close(1006, 'network');
    jasmine.clock().tick(1000);

    const replacement = MockWebSocket.instances[1];
    replacement.open();

    expect(service.getStatus()).toBe('reconnecting');
    (service as any).acknowledgeRejoin();
    expect(service.getStatus()).toBe('connected');
    expect(service.getReconnectAttempts()).toBe(0);
  });

  it('replacementBeforeFirstJoined_StaysReadyForInitialMicrophoneJoin', () => {
    let rejoinRequests = 0;
    const subscription = service.rejoinRequired$.subscribe(() => rejoinRequests++);
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    first.close(1006, 'network');
    jasmine.clock().tick(1000);

    const replacement = MockWebSocket.instances[1];
    replacement.open();

    expect(service.getStatus()).toBe('connected');
    expect(rejoinRequests).toBe(1);
    expect((service as any).rejoinDeadlineTimer).toBeUndefined();

    service.sendMessage({ type: 'join', name: 'Alice' });

    expect(replacement.sentMessages).toEqual([
      JSON.stringify({ type: 'join', name: 'Alice' })
    ]);
    jasmine.clock().tick(10000);
    expect(MockWebSocket.instances.length).toBe(2);
    subscription.unsubscribe();
  });

  it('firstJoinedAfterReconnect_ResetsRetryCountAndRejoinState', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    first.close(1006, 'network');
    jasmine.clock().tick(1000);

    const replacement = MockWebSocket.instances[1];
    replacement.open();
    expect(service.getReconnectAttempts()).toBe(1);

    service.acknowledgeRejoin();

    expect(service.getStatus()).toBe('connected');
    expect(service.getReconnectAttempts()).toBe(0);
    expect((service as any).awaitingRejoin).toBeFalse();
    expect((service as any).rejoinDeadlineTimer).toBeUndefined();
  });

  it('rejoinWithoutAcknowledgement_ClosesCurrentReplacementAndSchedulesNextRetry', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    first.close(1006, 'network');
    jasmine.clock().tick(1000);

    const replacement = MockWebSocket.instances[1];
    replacement.open();

    jasmine.clock().tick(4999);
    expect(replacement.closeArgs).toEqual([]);

    jasmine.clock().tick(1);
    expect(replacement.closeArgs).toEqual([4000, 'Rejoin acknowledgement timed out']);
    expect((service as any).ws).toBeUndefined();

    jasmine.clock().tick(1999);
    expect(MockWebSocket.instances.length).toBe(2);
    jasmine.clock().tick(1);
    expect(MockWebSocket.instances.length).toBe(3);
  });

  it('reconnectExhaustion_EmitsOneTerminalIssueAfterFourteenAttempts', () => {
    const delays = [1000, 2000, 4000, 8000, ...Array<number>(10).fill(10000)];
    dropJoinedSocket();

    for (const [index, delay] of delays.entries()) {
      jasmine.clock().tick(delay - 1);
      expect(MockWebSocket.instances.length).toBe(index + 1);
      jasmine.clock().tick(1);
      expect(MockWebSocket.instances.length).toBe(index + 2);
      expect(service.getReconnectAttempts()).toBe(index + 1);
      expect(terminalIssues).toEqual([]);
      MockWebSocket.instances[index + 1].close(1006, 'network');
    }

    expect(delays.reduce((total, delay) => total + delay, 0)).toBe(115000);
    expect(service.getMaxReconnectAttempts()).toBe(14);
    expect(terminalIssues).toEqual(['room.failedToReconnect']);

    jasmine.clock().tick(60000);
    expect(terminalIssues).toEqual(['room.failedToReconnect']);
    expect(MockWebSocket.instances.length).toBe(15);
  });

  it('hungConnectingSocket_IsAbandonedAfterTenSecondsAndCountsAsFailedAttempt', () => {
    dropJoinedSocket();
    jasmine.clock().tick(1000);
    const hung = MockWebSocket.instances[1];

    jasmine.clock().tick(9999);
    expect(hung.closeArgs).toEqual([]);
    jasmine.clock().tick(1);

    expect(hung.closeArgs[0]).toBe(4000);
    expect(service.getStatus()).toBe('reconnecting');
    expect(service.getReconnectAttempts()).toBe(1);
    jasmine.clock().tick(2000);
    expect(MockWebSocket.instances.length).toBe(3);
    expect(service.getReconnectAttempts()).toBe(2);
  });

  it('hungFirstConnection_IsAbandonedAndRetried', () => {
    service.connect('client-1');

    jasmine.clock().tick(11000);

    expect(MockWebSocket.instances.length).toBe(2);
  });

  it('openSocket_IsNotAbandonedByTheConnectTimeout', () => {
    service.connect('client-1');
    MockWebSocket.instances[0].open();

    jasmine.clock().tick(60000);

    expect(MockWebSocket.instances.length).toBe(1);
    expect(service.getStatus()).toBe('connected');
  });

  describe('early retry triggers', () => {
    const comeOnline = (): void => { window.dispatchEvent(new Event('online')); };
    const changeVisibility = (): void => { document.dispatchEvent(new Event('visibilitychange')); };

    it('online_RetriesPendingAttemptImmediatelyWithoutParallelSockets', () => {
      dropJoinedSocket();

      comeOnline();
      expect(MockWebSocket.instances.length).toBe(2);

      comeOnline();
      changeVisibility();
      jasmine.clock().tick(5000);
      expect(MockWebSocket.instances.length).toBe(2);
    });

    it('becomingVisible_RetriesPendingAttemptImmediately', () => {
      spyOnProperty(document, 'visibilityState', 'get').and.returnValue('visible');
      dropJoinedSocket();

      changeVisibility();

      expect(MockWebSocket.instances.length).toBe(2);
    });

    it('becomingHidden_DoesNotRetry', () => {
      spyOnProperty(document, 'visibilityState', 'get').and.returnValue('hidden');
      dropJoinedSocket();

      changeVisibility();

      expect(MockWebSocket.instances.length).toBe(1);
    });

    it('repeatedEarlyRetries_DoNotConsumeTheAttemptBudget', () => {
      dropJoinedSocket();

      for (let index = 0; index < 30; index++) {
        comeOnline();
        MockWebSocket.instances[MockWebSocket.instances.length - 1].close(1006, 'network');
      }

      expect(MockWebSocket.instances.length).toBe(31);
      expect(service.getReconnectAttempts()).toBe(0);
      expect(terminalIssues).toEqual([]);
      jasmine.clock().tick(1000);
      expect(MockWebSocket.instances.length).toBe(32);
      expect(service.getReconnectAttempts()).toBe(1);
    });

    it('whenConnectedOrDisconnected_DoNothing', () => {
      service.connect('client-1');
      MockWebSocket.instances[0].open();
      service.acknowledgeRejoin();
      comeOnline();
      expect(MockWebSocket.instances.length).toBe(1);

      MockWebSocket.instances[0].close(1006, 'network');
      service.disconnect();
      comeOnline();
      changeVisibility();

      expect(MockWebSocket.instances.length).toBe(1);
    });

    it('disconnectAndTerminalIssue_RemoveListeners', () => {
      const removeFromWindow = spyOn(window, 'removeEventListener').and.callThrough();
      const removeFromDocument = spyOn(document, 'removeEventListener').and.callThrough();
      service.connect('client-1');
      MockWebSocket.instances[0].open();

      service.disconnect();

      expect(removeFromWindow).toHaveBeenCalledWith('online', jasmine.any(Function));
      expect(removeFromDocument).toHaveBeenCalledWith('visibilitychange', jasmine.any(Function));
    });
  });

  describe('drop measurement', () => {
    let monitor: DropMonitorService;

    beforeEach(() => {
      monitor = TestBed.inject(DropMonitorService);
    });

    it('closeOfAJoinedSocket_StartsMeasuringWithItsCloseCode', () => {
      const begin = spyOn(monitor, 'begin').and.callThrough();
      dropJoinedSocket();

      expect(begin).toHaveBeenCalledOnceWith(1006);
    });

    it('errorFollowedByClose_KeepsTheCloseCode', () => {
      service.connect('client-1');
      const socket = MockWebSocket.instances[0];
      socket.open();
      service.acknowledgeRejoin();

      socket.onerror?.();
      socket.onclose?.({ code: 1006 } as CloseEvent);

      expect(monitor.snapshot().closeCode).toBe(1006);
    });

    it('lossBeforeFirstJoin_IsNotMeasured', () => {
      const begin = spyOn(monitor, 'begin').and.callThrough();
      service.connect('client-1');
      MockWebSocket.instances[0].open();

      MockWebSocket.instances[0].close(1006, 'network');

      expect(begin).not.toHaveBeenCalled();
    });

    it('completedRejoin_EndsMeasuring', () => {
      dropJoinedSocket();
      jasmine.clock().tick(1000);
      MockWebSocket.instances[1].open();
      const end = spyOn(monitor, 'end').and.callThrough();

      service.acknowledgeRejoin();

      expect(end).toHaveBeenCalled();
    });
  });

  it('staleSocketClose_CannotResetSuccessfulSocket', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    const staleClose = first.onclose;
    first.close(1006, 'network');
    jasmine.clock().tick(1000);

    const replacement = MockWebSocket.instances[1];
    replacement.open();
    (service as any).acknowledgeRejoin();
    expect(service.getStatus()).toBe('connected');

    staleClose?.({ code: 1006, reason: 'stale' } as CloseEvent);

    expect(service.getStatus()).toBe('connected');
    expect(service.getReconnectAttempts()).toBe(0);
    expect(MockWebSocket.instances.length).toBe(2);
  });

  it('explicitDisconnect_CancelsReconnectTimer', () => {
    service.connect('client-1');
    MockWebSocket.instances[0].open();
    service.acknowledgeRejoin();
    MockWebSocket.instances[0].close(1006, 'network');

    service.disconnect();
    jasmine.clock().tick(60000);

    expect(MockWebSocket.instances.length).toBe(1);
    expect(service.getStatus()).toBe('disconnected');
    expect(terminalIssues).toEqual([]);
  });

  it('reconnectDoesNotStartParallelLoops', () => {
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    first.close(1006, 'network');
    first.emitStaleClose();

    jasmine.clock().tick(1000);

    expect(MockWebSocket.instances.length).toBe(2);
    expect(service.getReconnectAttempts()).toBe(1);
  });

  it('reconnectFlushFailure_StillEmitsRejoinAndRetainsQueuedMessage', () => {
    let rejoinRequests = 0;
    const subscription = (service as any).rejoinRequired$.subscribe(() => rejoinRequests++);
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    first.close(1006, 'network');
    service.sendMessage({ type: 'heartbeat' });
    jasmine.clock().tick(1000);

    const replacement = MockWebSocket.instances[1];
    replacement.throwOnSend = true;
    replacement.open();

    expect(rejoinRequests).toBe(1);
    expect((service as any).messageQueue).toEqual([{ type: 'heartbeat' }]);
    subscription.unsubscribe();
  });

  it('replacementOpen_DiscardsStaleJoinResponseBeforeRejoin', () => {
    let rejoinRequests = 0;
    const subscription = (service as any).rejoinRequired$.subscribe(() => rejoinRequests++);
    service.connect('client-1');
    const first = MockWebSocket.instances[0];
    first.open();
    service.acknowledgeRejoin();
    first.close(1006, 'network');
    service.sendMessage({ type: 'join-response', response: 'stale-response' });
    jasmine.clock().tick(1000);

    const replacement = MockWebSocket.instances[1];
    replacement.open();

    expect(replacement.sentMessages).not.toContain(
      JSON.stringify({ type: 'join-response', response: 'stale-response' })
    );
    expect((service as any).messageQueue).toEqual([]);
    expect(rejoinRequests).toBe(1);
    subscription.unsubscribe();
  });
});
