# Critical Issues Audit

Date: 2026-09-06
Branch: `main`
Reported symptom: participants join the room but cannot hear each other.

This document records every defect found during the audit. Line numbers refer to the state of the
repository at commit `0bf6600`.

## Severity summary

| # | Severity | Area | Defect | Status |
|---|----------|------|--------|--------|
| 1 | Critical | Backend | Reconnect race destroys the freshly registered connection | Fixed |
| 2 | Critical | Backend | Concurrent `SendAsync` on a single WebSocket | Fixed |
| 3 | Critical | Backend | Receive loop never reassembles fragmented messages | Fixed |
| 4 | Critical | Frontend | Peer torn down permanently on transient `disconnected` | Fixed |
| 5 | High | Frontend | WebSocket reconnect removed; any blip ejects the user | Fixed |
| 6 | High | Frontend | Queued ICE candidates discarded when the peer is created | Fixed |
| 7 | Medium | Backend | `GetProperty` throws on malformed `answer` / `ice` payloads | Fixed |
| 8 | Medium | Frontend | Microphone track swapped after peers were created | Fixed |

---

## 1. Reconnect race destroys the freshly registered connection (Critical, fixed)

Files: `backend/Program.cs:74-111`, `backend/Services/WebSocketHandlerService.cs:125`

`ClientIdService` persists `clientId` in `localStorage`, so every reload reconnects with the same
identifier. The `/ws` handler then runs this sequence:

1. It finds the existing open socket for that `clientId`, closes it, and calls
   `handlerService.CleanupConnection(clientId)` (`Program.cs:88`).
2. It registers the new socket with `connectionService.AddConnection(clientId, ws)` and starts the
   new handler.
3. The old handler's receive loop finally unblocks, and its own
   `finally { handlerService.CleanupConnection(clientId); }` (`Program.cs:111`) runs. Because cleanup
   is keyed only by `clientId`, it removes the participant and the **new** socket.

Cleanup was not identity-aware, so a stale handler could evict a newer socket. Afterwards
`WebSocketConnectionService.GetConnection(id)` returns `null` and `RoomService.HasParticipant(id)`
returns `false`. Every relayed `offer`, `answer`, and `ice` addressed to that participant is dropped
without a trace, and `BroadcastService` skips them. The user appears to be in the room while being
invisible to signaling. This is the direct cause of the reported symptom.

Fix: cleanup and connection removal are guarded by a reference-equality check against the currently
registered socket. A superseded handler logs and changes nothing.

## 2. Concurrent `SendAsync` on a single WebSocket (Critical, fixed)

Files: `backend/Services/WebSocketMessageService.cs:9-16`, `backend/Services/BroadcastService.cs:26`,
`backend/Services/WebSocketHandlerService.cs:49`

`BroadcastService.BroadcastToParticipants` starts one `Task.Run` per connection, `SignalingService`
relays offer/answer/ice to the same sockets concurrently, and the heartbeat task writes raw `ping`
frames directly to the socket. `System.Net.WebSockets.WebSocket` permits only one outstanding send.
Overlapping sends throw `InvalidOperationException` ("There is already one outstanding SendAsync call
in progress") and can abort the connection mid-frame. With ICE trickle the message rate is high
enough that this happens routinely once three or more participants are present.

Fix: all sends for a given socket are serialized behind a per-socket `SemaphoreSlim`, and the
heartbeat `ping` is routed through the same path instead of writing to the socket directly.

## 3. Receive loop never reassembles fragmented messages (Critical, fixed)

File: `backend/Services/WebSocketHandlerService.cs:34,99`

The receive buffer is 4096 bytes and `result.EndOfMessage` is ignored. A payload larger than the
buffer is cut into pieces, and each piece is handed to `SignalingService.ProcessMessageAsync`, which
rejects it as `Invalid JSON`. SDP offers with a full codec list exceed 4 KB, so those peers never
negotiate.

Verified fix: `WebSocketHandlerService.HandleWebSocketAsync` now reassembles text fragments into a
bounded per-message buffer, decodes strict UTF-8, and dispatches one complete payload to
`SignalingService.ProcessMessageAsync`. `MaxMessageBytes` is 64 KiB. The 65,537th byte closes with
`MessageTooBig` before dispatch. Binary frames receive an error message and are not parsed as JSON;
the connection remains available for later text frames. Close frames bypass JSON.

Evidence: `WebSocketHandlerServiceTests.HandleWebSocketAsync_ReassemblesFragmentedText_AndDispatchesOnce`,
`HandleWebSocketAsync_AcceptsPayloadAtMaxMessageBytes`,
`HandleWebSocketAsync_ClosesWithMessageTooBigBeforeDispatch`,
`HandleWebSocketAsync_RejectsBinaryWithoutJsonParsing`, and
`HandleWebSocketAsync_StopsOnCloseFrame`; full backend run passed 72 tests.

## 4. Peer torn down permanently on transient `disconnected` (Critical, fixed)

Files: `frontend/src/app/services/peer-connection.service.ts:106,119`,
`frontend/src/app/services/health-monitor.service.ts:75-92`

`removeParticipant` is called from three places when the state is `failed`, `disconnected`, or
`closed`: `onconnectionstatechange`, `oniceconnectionstatechange`, and the health check that runs
every 3 seconds. ICE `disconnected` is a normal transient state that usually recovers on its own. The
retry path (`MAX_RETRIES = 2`) was removed in commit `de941c8`, and the backend only sends
`participant-joined` once, so the peer connection is never recreated. Audio stops and never returns.

Verified fix: `PeerConnectionService` treats `disconnected` as transient for a 5-second grace
period, routes failed peers through bounded `requestRecovery` with 1-second and 2-second delays,
and lets the state handler perform final cleanup for closed peers. Peer generations guard callbacks,
timers, ICE drains, and replacement peers. `HealthMonitorService` requests recovery for failed or
closed health states without removing transient peers.

Evidence: Task 3 focused `peer-connection.service.spec.ts` and `health-monitor.service.spec.ts`
passed 22 tests after recovery fixes; full frontend run passed 82 tests.

## 5. WebSocket reconnect removed; any blip ejects the user (High, fixed)

Files: `frontend/src/app/services/websocket.service.ts:27`,
`frontend/src/app/services/health-monitor.service.ts:53`,
`frontend/src/app/room/room.component.ts` (`localIssueEffect`, `dropCurrentUser`)

Commit `de941c8` set `maxReconnectAttempts = 0` and deleted `attemptReconnect`. The health monitor
converts any status other than `connected` into the `room.disconnected` local issue, and
`dropCurrentUser` then removes the user from the call and navigates away. A single network hiccup
ends the session with no recovery.

Verified fix: `WebSocketService` retains session intent and client ID through unexpected transport
loss. `RoomComponent` and `RoomStateService` retain room credentials, while `AudioService` retains
the active local audio stream. It permits one reconnect timer with delays of 1, 2, 4, 8, and
10 seconds, capped at five attempts. Replacement sockets emit `rejoinRequired$`; status stays
`reconnecting` until `acknowledgeRejoin()` receives the normal `joined` response. One terminal issue
is emitted after exhaustion. Socket generations suppress stale events. `RoomComponent` resets peers
and repeats join without cleaning local audio.

Evidence: reconnect and room coverage is included in the full ChromeHeadless run, which passed 82
tests. The focused cases cover rejoin acknowledgement, five-attempt exhaustion, stale socket close,
explicit disconnect, parallel-loop prevention, peer reset without audio cleanup, and joined-message
acknowledgement.

## 6. Queued ICE candidates discarded when the peer is created (High, fixed)

File: `frontend/src/app/services/peer-connection.service.ts:133`

`handleIce` queues candidates in `iceQueues` when no peer connection exists yet.
`createPeerConnection` then executes `this.iceQueues.set(remoteId, [])`, overwriting that queue.
Ordering is not guaranteed: `BroadcastService` dispatches `participant-joined` through a
fire-and-forget `Task.Run` while `offer` and `ice` are relayed on a separate path, so candidates can
arrive before the peer exists. Losing the first host candidates degrades or prevents connectivity.

Verified fix: `PeerConnectionService.handleIce` preserves per-participant queues. A serialized
`drainIceQueue` applies candidates in arrival order only after the remote-description prerequisite,
retains failed candidates for bounded retry, and clears queues only after success or intentional peer
removal. Peer generation checks prevent stale drains from touching replacement peers.

Evidence: Task 3 focused peer and health suites passed 22 tests, including early ICE ordering,
serialized drain, transient add failure retention, and queue cleanup; full frontend run passed 82
tests.

## 7. `GetProperty` throws on malformed `answer` / `ice` payloads (Medium, fixed)

File: `backend/Services/SignalingService.cs:289,311`

Verified fix: For `answer` and `ice`, `SignalingService.ProcessMessageAsync` validates required
non-empty JSON strings before lookup or relay. `answer` validates `toId` and `sdp`; `ice` validates `toId` and
`candidate`, while allowing an explicitly present empty end-of-candidates value. Invalid kinds,
missing fields, null, empty, and whitespace values return category-specific client errors without
throwing or relaying.

Evidence: `SignalingServiceTests` passed 42 focused tests; full backend run passed 72 tests.

`HandleAnswerAsync` and `HandleIceAsync` use `data.GetProperty("toId")` without checking for the
property. A missing field raises `KeyNotFoundException`, which the outer catch converts into a
generic `Processing failed` error. `HandleOfferAsync` already uses `TryGetProperty` and should be the
model for both.

## 8. Microphone track swapped after peers were created (Medium, fixed)

File: `frontend/src/app/services/audio.service.ts:61`

`requestMicrophoneAccess` sets `microphoneGranted` to `true` before awaiting `setupMicrophoneGain()`.
The room component's microphone effect reacts immediately and can create peer connections that
`addTrack` the original device track. `setupMicrophoneGain` then removes that track from
`localStream` and adds a processed `MediaStreamDestination` track, so already-created senders keep
the unprocessed track and the microphone level control has no effect on them. Separately, if the
`AudioContext` is suspended later, the processed track emits silence.

Verified fix: `AudioService.microphoneGranted$` becomes true only after the processed destination
track, gain node, local stream, and running `AudioContext` are ready. It calls
`PeerConnectionService.replaceLocalTrack` before stopping raw capture. Gain updates reuse the active
node. Superseded requests and suspended contexts fail safely. Cleanup is idempotent and stops both
raw capture and processed tracks.

Evidence: Task 5 focused audio and peer suites passed 32 tests; production frontend build passed;
full frontend run passed 82 tests.
