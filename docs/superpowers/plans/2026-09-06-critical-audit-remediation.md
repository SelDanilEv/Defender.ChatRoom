# Critical Audit Remediation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remediate critical audit issues #3 through #8 while preserving audio-only behavior and already-fixed issues #1 and #2.

**Architecture:** Backend reassembles bounded WebSocket messages before one signaling dispatch, then validates answer and ICE fields before routing. Frontend peer state owns ICE queues, generation guards, grace timers, and bounded recovery; WebSocket state owns reconnect attempts while RoomComponent retains session intent and rebuilds peers. AudioService exposes only a processed ready microphone track and coordinates sender replacement and resource cleanup.

**Tech Stack:** .NET 8 Minimal API, C# WebSocket and System.Text.Json, xUnit, Moq, Angular, TypeScript, WebRTC, Jasmine, Karma, RxJS signals.

**Spec:** docs/superpowers/specs/2026-09-06-critical-audit-remediation-design.md

## Global Constraints

- Preserve all existing dirty files and changes, including current fixes for issues #1 and #2. Inspect before editing; never overwrite unrelated work.
- Scope implementation to audit issues #3 through #8. Keep current signaling envelopes backward compatible except for explicit reconnect lifecycle events.
- TDD order mandatory per task: add focused failing tests, run focused RED command, make smallest GREEN change, then run focused and relevant regression tests.
- Do not write production code before its focused failing test exists. Do not stage or commit any file.
- Keep connection, peer, timer, socket, and media cleanup idempotent. Every asynchronous callback verifies current socket or peer generation before changing state.
- Keep scope audio-only. Add no video, screen share, chat, persistence, authentication, or unrelated UI behavior.
- Change docs/CRITICAL-ISSUES-AUDIT.md to Fixed only after fresh focused tests and full backend and frontend proof in Task 6 pass. Preserve original findings and add concise evidence.
- Keep docs/PROJECT_GUIDE.md aligned with implemented interfaces and behavior. Do not claim behavior before tests prove it.

## File Map

- backend/Services/WebSocketHandlerService.cs: bounded receive loop, frame assembly, binary rejection, close handling.
- backend/Services/SignalingService.cs: safe answer and ICE field validation and protocol errors.
- backend/Defender.ChatRoom.Tests/FakeWebSocket.cs: scripted receive frames and captured send and close data.
- backend/Defender.ChatRoom.Tests/WebSocketHandlerServiceTests.cs: framing, exact-limit, overflow, binary, and close tests.
- backend/Defender.ChatRoom.Tests/SignalingServiceTests.cs: malformed and valid answer and ICE routing tests.
- frontend/src/app/services/peer-connection.service.ts: ICE queue ownership, serialized drain, peer generations, grace period, and bounded recovery.
- frontend/src/app/services/health-monitor.service.ts: health reporting through peer recovery coordinator and reconnect-aware local status.
- frontend/src/app/services/peer-connection.service.spec.ts: ICE and peer lifecycle tests.
- frontend/src/app/services/health-monitor.service.spec.ts: health monitor behavior tests.
- frontend/src/app/services/websocket.service.ts: bounded reconnect state machine, socket generations, rejoin lifecycle, and terminal issue.
- frontend/src/app/services/websocket.service.spec.ts: backoff, stale socket, rejoin acknowledgement, and explicit leave tests.
- frontend/src/app/room/room.component.ts: desired session retention, peer rebuild on rejoin, and terminal disconnect handling.
- frontend/src/app/room/room.component.spec.ts: room rejoin and terminal-drop tests.
- frontend/src/app/services/audio.service.ts: processed-track readiness, sender replacement, request generations, and graph cleanup.
- frontend/src/app/services/audio.service.spec.ts: microphone readiness, replacement, cleanup, retry, gain, and suspension tests.
- docs/CRITICAL-ISSUES-AUDIT.md: final status and evidence for issues #3 through #8.
- docs/PROJECT_GUIDE.md: final receive, signaling, peer, reconnect, audio, and test guidance.

---

### Task 1: Reassemble and bound fragmented backend frames (#3)

**Files:**
- Modify: backend/Services/WebSocketHandlerService.cs
- Modify: backend/Defender.ChatRoom.Tests/FakeWebSocket.cs
- Modify: backend/Defender.ChatRoom.Tests/WebSocketHandlerServiceTests.cs

**Interfaces:**
- Preserve public Task HandleWebSocketAsync(string connectionId, WebSocket ws) and void CleanupConnection(string connectionId, WebSocket ws).
- Add private const int MaxMessageBytes = 64 * 1024.
- Add private receive helper Task<ReceivedWebSocketMessage> ReceiveMessageAsync(WebSocket ws, byte[] transportBuffer, CancellationToken cancellationToken), or equivalent private result type with explicit text, close, binary, and too-large outcomes.
- Extend test-only FakeWebSocket with scripted ReceiveAsync frames, captured text payloads, and captured CloseAsync status. Keep existing send-serialization counters.

- [ ] Step 1: Write failing tests. Add HandleWebSocketAsync_ReassemblesFragmentedText_AndDispatchesOnce, HandleWebSocketAsync_AcceptsPayloadAtMaxMessageBytes, HandleWebSocketAsync_ClosesWithMessageTooBigBeforeDispatch, HandleWebSocketAsync_RejectsBinaryWithoutJsonParsing, and HandleWebSocketAsync_StopsOnCloseFrame. Script frames with FakeWebSocket.EnqueueReceiveFrame, ending with a close frame. Use valid fragmented join JSON and assert one joined response. Use valid JSON padded to exactly 65536 UTF-8 bytes and assert normal processing. Use a valid join payload of 65537 bytes and assert no joined response plus WebSocketCloseStatus.MessageTooBig. Assert binary sends one protocol error and no JSON parser error. Assert close frames produce no signaling response.

    [Fact]
    public async Task HandleWebSocketAsync_ReassemblesFragmentedText_AndDispatchesOnce()
    {
        var (sut, roomService, connectionService) = CreateSutWithServices();
        var ws = new FakeWebSocket();
        connectionService.AddConnection("conn1", ws);
        ws.EnqueueTextFrame("{\"type\":\"join\",\"name\":", endOfMessage: false);
        ws.EnqueueTextFrame("\"Alice\",\"muted\":false}", endOfMessage: true);
        ws.EnqueueCloseFrame();

        await sut.HandleWebSocketAsync("conn1", ws);

        Assert.Single(ws.SentTextMessages.Where(message => message.Contains("\"type\":\"joined\"")));
        Assert.Equal("Alice", roomService.GetParticipant("conn1")?.Name);
    }

- [ ] Step 2: Run focused RED test.

    dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj --filter FullyQualifiedName~WebSocketHandlerServiceTests

    Expected: FAIL. Current handler dispatches each fragment and emits invalid-JSON errors; FakeWebSocket lacks scripted receive and captured close support; over-limit input is not closed with status 1009.

- [ ] Step 3: Make minimal GREEN change. Reuse one 4096-byte transport buffer and a fresh MemoryStream per message. Loop ReceiveAsync until EndOfMessage; count result.Count bytes before append and close with MessageTooBig before any append that would exceed 65536 bytes. Decode complete text with strict UTF-8, call ProcessMessageAsync once, route pong without JSON parsing, stop cleanly on close, and send a protocol error for binary. Dispose or reset the accumulator on complete dispatch, close, overflow, cancellation, and exceptions. Keep heartbeat sends through WebSocketMessageService and preserve identity-aware cleanup.

- [ ] Step 4: Run focused GREEN and regression tests.

    dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj --filter FullyQualifiedName~WebSocketHandlerServiceTests
    dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj --filter FullyQualifiedName~WebSocketMessageServiceTests

    Expected: PASS. Fragmented text produces one dispatch, 65536 bytes is accepted, byte 65537 closes with 1009, binary never enters JSON parsing, close frames reach cleanup, and existing serialized-send and stale-socket tests stay green.

### Task 2: Validate answer and ICE signaling payloads (#7)

**Files:**
- Modify: backend/Services/SignalingService.cs
- Create: backend/Defender.ChatRoom.Tests/SignalingServiceTests.cs
- Reuse: backend/Defender.ChatRoom.Tests/FakeWebSocket.cs

**Interfaces:**
- Preserve public Task ProcessMessageAsync(string connectionId, WebSocket ws, string message).
- Change private handlers to Task HandleAnswerAsync(string connectionId, WebSocket senderWs, JsonElement data) and Task HandleIceAsync(string connectionId, WebSocket senderWs, JsonElement data).
- Add private bool TryGetRequiredString(JsonElement data, string propertyName, out string value), requiring JSON String and rejecting missing, null, empty, and whitespace values.
- Add category errors Invalid answer payload and Invalid ice payload. Log rejected category before returning. Validate all consumed strings before target lookup or relay. Permit present empty candidate only as documented ICE end-of-candidates.

- [ ] Step 1: Write failing tests. Create SignalingServiceTests with real SignalingService, WebSocketConnectionService, RoomService, BroadcastService, and captured FakeWebSocket instances. Add parameterized tests for answer.toId and ice.toId values missing, null, 1, true, object, array, empty, and whitespace. Add tests for invalid answer.sdp, invalid ice.candidate, valid answer relay, valid ICE relay, and valid empty ICE candidate relay. Assert malformed calls complete without throwing, send one error to sender, and send nothing to target. Assert valid messages relay expected fromId and payload.

    [Theory]
    [InlineData("missing")]
    [InlineData("null")]
    [InlineData("1")]
    [InlineData("true")]
    [InlineData("{}")]
    [InlineData("[]")]
    [InlineData("\"\"")]
    [InlineData("\"   \"")]
    public async Task ProcessMessageAsync_RejectsInvalidAnswerToId(string value)
    {
        var message = value == "missing"
            ? "{\"type\":\"answer\",\"sdp\":\"answer\"}"
            : $"{{\"type\":\"answer\",\"toId\":{value},\"sdp\":\"answer\"}}";

        await service.ProcessMessageAsync("sender", sender, message);

        Assert.Contains("Invalid answer payload", sender.SentTextMessages.Single());
        Assert.Empty(target.SentTextMessages);
    }

- [ ] Step 2: Run focused RED test.

    dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj --filter FullyQualifiedName~SignalingServiceTests

    Expected: FAIL. Current GetProperty("toId") throws for missing fields and non-object shapes; current GetString handling silently accepts invalid values or returns without a client protocol error.

- [ ] Step 3: Make minimal GREEN change. Replace answer and ICE GetProperty calls with TryGetProperty plus ValueKind checks. Pass sender WebSocket into both handlers. Validate toId and each consumed string before target lookup or SendMessageAsync; return one category-specific error for invalid input and never throw KeyNotFoundException. Keep relay envelopes and valid routing unchanged. Guard top-level type ValueKind before GetString so malformed protocol input returns Invalid type without an exception.

- [ ] Step 4: Run focused GREEN and backend regression tests.

    dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj --filter FullyQualifiedName~SignalingServiceTests
    dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj

    Expected: PASS. All invalid JSON kinds complete deterministically with client errors, no malformed message is relayed, valid answer and ICE messages preserve current envelopes, and all backend tests pass.

### Task 3: Preserve early ICE and coordinate peer health (#6 and #4)

**Files:**
- Modify: frontend/src/app/services/peer-connection.service.ts
- Modify: frontend/src/app/services/health-monitor.service.ts
- Modify: frontend/src/app/services/peer-connection.service.spec.ts
- Modify: frontend/src/app/services/health-monitor.service.spec.ts

**Interfaces:**
- Preserve createPeerConnection(remoteId, remoteName, muted, shouldOffer, localStream, volume, sendMessage) and existing signaling handlers.
- Add public requestRecovery(remoteId: string): void; HealthMonitorService calls it for failed or closed peers and never calls removeParticipant for transient disconnected.
- Keep iceQueues as Map<string, PendingIceCandidate[]>, with candidate text and bounded retry count. Queue ownership stays with remote ID until successful addIceCandidate or intentional removal.
- Add private drainIceQueue(remoteId: string, generation: number): Promise<void> behind one per-peer drain gate.
- Add private isCurrentPeer(remoteId: string, peerConnection: RTCPeerConnection, generation: number): boolean.
- Store per-peer rebuild data as PeerConfig with remoteName, muted, shouldOffer, localStream, volume, and sendMessage.
- Recovery delays are exactly 1000 ms and 2000 ms, maximum two attempts, and disconnected grace exactly 5000 ms.

- [ ] Step 1: Write failing tests. Add handleIce_PreservesCandidatesBeforePeerCreation_AndDrainsInArrivalOrder, drainIceQueue_RetainsCandidateAfterTransientAddFailure, disconnectedPeer_RemainsDuringFiveSecondGrace, failedPeer_UsesBoundedOneAndTwoSecondRecovery, failedPeer_RemovesAfterSecondRecoveryFailure, stalePeerCallback_CannotMutateReplacement, and removeParticipant_ClearsIceQueueAndRecoveryState. Update health tests with healthCheck_DoesNotRemoveDisconnectedPeer and healthCheck_RequestsRecoveryForFailedPeer. Use a fake RTCPeerConnection with controllable remoteDescription, connectionState, iceConnectionState, addIceCandidate, createOffer, setLocalDescription, restartIce, and close; use jasmine.clock for five-second and backoff timers.

    it('handleIce preserves candidates before peer creation and drains in arrival order', async () => {
      await service.handleIce('remote-1', '{"candidate":"first"}');
      await service.handleIce('remote-1', '{"candidate":"second"}');

      await service.createPeerConnection('remote-1', 'Alice', false, false, localStream, 80, sendMessage);
      peer.remoteDescription = { type: 'offer', sdp: 'v=0' } as RTCSessionDescription;
      await service.handleAnswer('remote-1', '{"type":"answer","sdp":"v=0"}');

      expect(peer.addIceCandidate.calls.allArgs()).toEqual([
        [{ candidate: 'first' }],
        [{ candidate: 'second' }],
      ]);
    });

- [ ] Step 2: Run focused RED test.

    cd frontend
    npm test -- --watch=false --browsers=ChromeHeadless --include=src/app/services/peer-connection.service.spec.ts --include=src/app/services/health-monitor.service.spec.ts

    Expected: FAIL. createPeerConnection overwrites queued ICE with an empty array; drainIceQueue deletes candidates before successful application; connection and ICE callbacks remove disconnected peers immediately; health checks remove every unhealthy peer and no recovery coordinator exists.

- [ ] Step 3: Make minimal GREEN change. Preserve an existing queue with get(remoteId) ?? []. Queue ICE when no peer exists or remoteDescription is absent. Serialize drains and remove each candidate only after addIceCandidate resolves; retain failed candidates with bounded retry metadata. Capture peer generation in every event callback, timer, drain, and recovery completion. On disconnected, keep peer and audio alive for 5000 ms, cancel timer and reset attempts on connected or completed. On failed, route through requestRecovery, clean up idempotently, use ICE restart when usable or rebuild from PeerConfig, wait 1000 ms then 2000 ms, and remove peer plus listeners, tracks, recovery state, and ICE queue after second failure. Treat closed as final cleanup. Change health monitor to tolerate reconnecting WebSocket status, ignore transient peer disconnection, and call requestRecovery for failed or closed peers.

- [ ] Step 4: Run focused GREEN and peer regression tests.

    npm test -- --watch=false --browsers=ChromeHeadless --include=src/app/services/peer-connection.service.spec.ts --include=src/app/services/health-monitor.service.spec.ts --include=src/app/services/peer-orchestrator.service.spec.ts

    Expected: PASS. Early candidates apply once and in order after the description prerequisite, failed candidate application retains the queue, disconnected audio survives grace, recovery is bounded and serialized, stale callbacks cannot remove replacement peers, and health checks request recovery instead of premature removal.

### Task 4: Restore bounded WebSocket reconnect, rejoin, and peer rebuild (#5)

**Files:**
- Modify: frontend/src/app/services/websocket.service.ts
- Modify: frontend/src/app/services/websocket.service.spec.ts
- Modify: frontend/src/app/room/room.component.ts
- Create: frontend/src/app/room/room.component.spec.ts

**Interfaces:**
- Preserve connect(clientId: string), sendMessage(message: WebSocketMessage), disconnect(), status signals, messages$, heartbeat, and activity tracking.
- Add read-only rejoinRequired$ and terminalIssue$ observables, plus public acknowledgeRejoin(): void.
- RoomComponent subscribes to rejoinRequired$, retains display name, passphrase, stable client ID, and local microphone stream, resets peer state, and sends original join or join-response flow. A joined message calls acknowledgeRejoin.
- Keep socketGeneration monotonically increasing. Every open, message, error, and close callback verifies generation and current socket reference.
- Use one reconnect timer and exact delays [1000, 2000, 4000, 8000, 10000], maximum five attempts. Reset attempts only after acknowledgeRejoin; emit one terminal issue after exhaustion. Explicit disconnect cancels timer, clears session intent, and suppresses stale events.

- [ ] Step 1: Write failing tests. Extend MockWebSocket with generation-safe event control. Add unexpectedClose_SchedulesOneAndTwoSecondReconnects, reconnectOpen_WaitsForRejoinAcknowledgement, reconnectExhaustion_EmitsOneTerminalIssueAfterFiveAttempts, staleSocketClose_CannotResetSuccessfulSocket, explicitDisconnect_CancelsReconnectTimer, and reconnectDoesNotStartParallelLoops. Create room.component.spec.ts with reconnectRequired_CleansPeersAndResendsJoinWithoutCleaningAudio and joinedMessage_AcknowledgesRejoinAndRebuildsParticipants. Use TestBed stubs for Router, TranslateService, ClientIdService, PeerOrchestratorService, SignalingHandlerService, WebSocketService, AudioService, PeerConnectionService, RoomStateService, and HealthMonitorService.

    it('reconnect open waits for rejoin acknowledgement', () => {
      service.connect('client-1');
      const first = MockWebSocket.instances[0];
      first.open();
      first.close(1006, 'network');
      jasmine.clock().tick(1000);

      const replacement = MockWebSocket.instances[1];
      replacement.open();

      expect(service.getStatus()).toBe('reconnecting');
      service.acknowledgeRejoin();
      expect(service.getStatus()).toBe('connected');
      expect(service.getReconnectAttempts()).toBe(0);
    });

- [ ] Step 2: Run focused RED test.

    cd frontend
    npm test -- --watch=false --browsers=ChromeHeadless --include=src/app/services/websocket.service.spec.ts --include=src/app/room/room.component.spec.ts

    Expected: FAIL. Current service has maxReconnectAttempts = 0, closes to disconnected without retry, has no rejoin observables or acknowledgement, resets state from stale socket callbacks, and RoomComponent drops the call on any non-connected health status.

- [ ] Step 3: Make minimal GREEN change. Convert WebSocketService to one reconnect state machine. Retain client ID and session intent after unexpected close or error, schedule one timer per attempt, create a new socket with a new generation, and leave status reconnecting until RoomComponent sends join or join-response and receives joined. Emit rejoinRequired only for replacement sockets. Keep local audio untouched while reconnecting. On rejoin event, RoomComponent clears peers and orchestrator pending state, preserves room credentials and microphone stream, and repeats normal join or challenge flow. On joined, acknowledge rejoin and let existing participant handling rebuild offers. After five failed attempts emit one terminal issue; only terminal issue invokes dropCurrentUser. Explicit leave and destroy cancel timers and unsubscribe. Keep heartbeat and message queue behavior bounded and generation-safe.

- [ ] Step 4: Run focused GREEN and integration-adjacent tests.

    npm test -- --watch=false --browsers=ChromeHeadless --include=src/app/services/websocket.service.spec.ts --include=src/app/room/room.component.spec.ts --include=src/app/services/signaling-handler.service.spec.ts --include=src/app/services/health-monitor.service.spec.ts

    Expected: PASS. A short socket interruption preserves session and audio, reconnect delays are bounded and observable, rejoin waits for acknowledgement, participant lists rebuild peers, explicit leave cancels recovery, and stale sockets cannot alter current status or room state.

### Task 5: Make processed microphone track ready, replace senders, and clean resources (#8)

**Files:**
- Modify: frontend/src/app/services/audio.service.ts
- Modify: frontend/src/app/services/audio.service.spec.ts
- Modify: frontend/src/app/services/peer-connection.service.ts
- Modify: frontend/src/app/services/peer-connection.service.spec.ts

**Interfaces:**
- Preserve requestMicrophoneAccess(): Promise<boolean>, getLocalStream(), getLocalAudioTrack(), mute, volume, mic-level, resume, and cleanup APIs.
- Add public replaceLocalTrack(previousTrack: MediaStreamTrack, nextTrack: MediaStreamTrack): Promise<void> to PeerConnectionService. Snapshot every sender from current peers and await sender.replaceTrack(nextTrack) only where sender.track === previousTrack.
- Keep localAudioTrack as active processed track and add explicit raw capture ownership, request generation, and one in-flight request. microphoneGranted becomes true only after active processed track, localStream, running AudioContext, gain node, and destination track are ready.
- Register one AudioContext.statechange listener per context. Attempt bounded resume when suspended; on failure set microphone error, clear readiness, and clean resources. setMicLevel changes existing GainNode.gain only.

- [ ] Step 1: Write failing tests. Add requestMicrophoneAccess_SetsGrantedOnlyAfterProcessedTrackReady, requestMicrophoneAccess_ReplacesTrackOnAllExistingSenders, requestMicrophoneAccess_StopsRawTrackAfterReplacement, requestMicrophoneAccess_IgnoresSupersededRequestCompletion, suspendedAudioContext_ReportsFailureAfterBoundedResume, setMicLevel_UpdatesExistingGainWithoutCreatingTrack, cleanup_IsIdempotentAndDoesNotStopReplacementTrack, and replaceLocalTrack_AwaitsEveryMatchingSender. Mock navigator.mediaDevices.getUserMedia, AudioContext, gain/source/destination nodes, raw and processed tracks, and peer senders. Assert peer creation cannot observe readiness before gain setup, all matching senders await replacement, raw and obsolete graph stop once, newer request wins, and new track remains live.

    it('requestMicrophoneAccess sets granted only after processed track is ready', async () => {
      const result = await service.requestMicrophoneAccess();

      expect(result).toBeTrue();
      expect(service.microphoneGranted$()).toBeTrue();
      expect(service.getLocalAudioTrack()).toBe(processedTrack);
      expect(peerConnectionMock.replaceLocalTrack).toHaveBeenCalledWith(rawTrack, processedTrack);
    });

- [ ] Step 2: Run focused RED test.

    cd frontend
    npm test -- --watch=false --browsers=ChromeHeadless --include=src/app/services/audio.service.spec.ts --include=src/app/services/peer-connection.service.spec.ts

    Expected: FAIL. Current code sets microphoneGranted before gain setup, does not await sender replacement, can leave raw senders active, silently returns on suspended-context failure, and does not model superseded asynchronous requests or obsolete track ownership.

- [ ] Step 3: Make minimal GREEN change. Split raw capture and active processed track ownership. Build and validate graph before setting readiness; on setup failure stop raw tracks, disconnect nodes, close context, clear stream, and expose existing microphone error key. Call PeerConnectionService.replaceLocalTrack before removing old track from localStream; then remove and stop only old raw track, disconnect obsolete nodes, close obsolete context, and retain new track. Serialize requests with monotonically increasing generation; stop and ignore stale completions. Keep cleanup idempotent and never stop replacement track. Handle statechange with bounded resume attempts and fail readiness if context cannot run. Keep gain slider updates on existing gain node.

- [ ] Step 4: Run focused GREEN and peer regression tests.

    npm test -- --watch=false --browsers=ChromeHeadless --include=src/app/services/audio.service.spec.ts --include=src/app/services/peer-connection.service.spec.ts --include=src/app/services/peer-orchestrator.service.spec.ts

    Expected: PASS. Processed audio is the only ready track, existing senders switch to it, raw and obsolete resources stop safely, stale requests cannot replace current media, suspended contexts cannot report false health, and gain changes do not create extra tracks.

### Task 6: Record verified status, align project guide, and run full checks (#3 through #8)

**Files:**
- Modify: docs/CRITICAL-ISSUES-AUDIT.md
- Modify: docs/PROJECT_GUIDE.md

**Interfaces:**
- Audit table keeps issue numbers, severity, area, and finding text. Only status cells for #3, #4, #5, #6, #7, and #8 change to Fixed after all focused and full checks pass.
- Project guide documents actual final names and signatures: WebSocketHandlerService.HandleWebSocketAsync, bounded MaxMessageBytes, SignalingService.ProcessMessageAsync, PeerConnectionService.requestRecovery, PeerConnectionService.replaceLocalTrack, WebSocketService.rejoinRequired$, WebSocketService.acknowledgeRejoin, and AudioService.microphoneGranted readiness ordering.

- [ ] Step 1: Run documentation RED check after Tasks 1 through 5.

    rg -n "#3|#4|#5|#6|#7|#8|Open|reconnect|fragment|ICE|microphone" docs/CRITICAL-ISSUES-AUDIT.md docs/PROJECT_GUIDE.md

    Expected: FAIL as status review. Audit still contains Open for one or more issues and project guide sections still describe the old one-read receive loop, zero reconnect attempts, discarded ICE queues, and readiness before gain setup.

- [ ] Step 2: Update status docs only after proof. Change six audit statuses to Fixed and append concise evidence under each finding with focused test names and full command results. Update project guide receive-loop, signaling validation, peer recovery, WebSocket reconnect and rejoin, audio readiness, and testing sections. Keep documentation English, audio-only, and consistent with implemented APIs. Alter no unrelated audit findings or historical commit references.

- [ ] Step 3: Run full backend proof.

    dotnet restore backend/Defender.ChatRoom.sln
    dotnet build backend/Defender.ChatRoom.sln
    dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj

    Expected: PASS for restore, solution build, and every backend test.

- [ ] Step 4: Run full frontend proof.

    cd frontend
    npm ci
    npm run build
    npm test -- --watch=false --browsers=ChromeHeadless

    Expected: PASS for production build and all frontend specs. Browser smoke check covers two browsers joining one room, bidirectional audio, mute, reconnect and rejoin, and clean leave.

- [ ] Step 5: Verify final status and working-tree safety.

    cd ..
    rg -n "\| (3|4|5|6|7|8) \|.*\| Fixed \|" docs/CRITICAL-ISSUES-AUDIT.md
    git diff --check
    git status --short

    Expected: six Fixed rows, no whitespace errors, and only intended source, test, and documentation changes alongside preserved pre-existing dirty files. No stage or commit operation is allowed.

