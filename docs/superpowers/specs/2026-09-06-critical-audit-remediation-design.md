# Critical Audit Remediation Design

Status: Approved design
Date: 2026-09-06
Scope: Audit issues #3 through #8 in `docs/CRITICAL-ISSUES-AUDIT.md`

## Goals

- Deliver complete WebSocket messages to the signaling layer without allowing unbounded memory growth.
- Reject malformed signaling payloads before they reach routing or WebRTC code.
- Preserve signaling events that arrive before a peer connection is ready.
- Recover from transient network and ICE failures without leaving stale connections behind.
- Make microphone processing part of the ready-state contract and keep every sender on the active track.

The implementation must keep connection and peer cleanup idempotent. A late callback from an old socket, peer connection, timer, or media request must not mutate replacement state.

## 1. Receive and bound fragmented WebSocket messages (#3)

### Design

Replace the current one-read dispatch with a per-message receive loop in `WebSocketHandlerService`.

- Read text frames into a per-message `MemoryStream` until `EndOfMessage` is true. Keep the transport buffer small and reusable; the accumulated payload is the bounded object.
- Define `MaxMessageBytes = 64 * 1024`. Count bytes, not decoded characters. Accept payloads at or below the limit. Before appending any fragment that would exceed the limit, stop reading the message and close the socket with WebSocket close status `MessageTooBig` (1009).
- Never dispatch a partial payload. Decode UTF-8 and call `SignalingService.ProcessMessageAsync` exactly once per complete text message.
- Handle a peer close frame through the existing close/cleanup path. Do not treat it as JSON. Reject unsupported binary messages through the protocol error path without passing binary data to the JSON parser.
- Dispose or reset the per-message accumulator after dispatch, close, or cancellation. A failed close handshake must still reach normal connection cleanup.

### Required behavior

- A fragmented JSON message is reconstructed byte-for-byte and processed once.
- A message of 65536 bytes is eligible for parsing; byte 65537 causes close status 1009 and no signaling dispatch.
- An overflow cannot allocate another unbounded buffer and cannot leave a truncated message available to the dispatcher.

## 2. Strict answer and ICE payload validation (#7)

### Design

Add shared validation helpers in `SignalingService` for required JSON string fields. Untrusted fields are read with `TryGetProperty`; no handler uses `GetProperty` for protocol input.

- `answer` requires `toId` to exist, have JSON value kind `String`, and contain a non-empty, non-whitespace value.
- `ice` applies the same rule to `toId`. Every other string member consumed by the handler must also be checked for the allowed JSON kind before reading it. Optional protocol members keep their documented nullability. An end-of-candidates empty `candidate` is allowed only where the existing protocol explicitly represents it.
- Do not coerce numbers, booleans, objects, arrays, or null into strings. Do not accept missing fields as empty values.
- On validation failure, log the rejected message category and return a client protocol error. Do not relay the message, throw `KeyNotFoundException`, or remove an otherwise valid socket.
- Keep routing and relay decisions after validation, so malformed input cannot trigger a lookup or send.

### Required behavior

Missing, null, non-string, empty, and whitespace `toId` values for `answer` and `ice` are rejected deterministically. Valid messages retain current routing behavior. Unit tests cover each invalid JSON kind and prove handler completion without an exception escaping the message processor.

## 3. Preserve and drain early ICE candidates (#6)

### Design

Make the ICE queue owned by the remote participant identifier and preserve it across peer creation.

- `handleIce` appends a candidate when no peer exists or when the peer lacks the remote-description prerequisite. It never replaces an existing queue with a new empty list.
- `createPeerConnection` obtains the existing queue, installs the peer state, and registers one serialized drain operation. Queue ownership moves only after the peer is ready to accept candidates.
- Drain after the required local/remote description step is complete, in arrival order. Remove each candidate only after `addIceCandidate` succeeds. If readiness or a transient add fails, retain the remaining candidates and retry through the same drain gate.
- A drain gate prevents concurrent drains from the signaling handler, participant-joined handler, and negotiation callbacks. A peer generation token prevents a drain for an old connection from adding to a replacement connection.
- Clear a queue only when its peer is intentionally removed or when all candidates have been applied. Log and retain a candidate that fails validation or cannot be applied after the bounded retry policy, then surface the peer failure through the recovery path.

### Required behavior

Candidates arriving before `createPeerConnection` survive creation, are applied once in order after the description prerequisite, and are not lost when participant-joined and ICE delivery race. Candidate queues do not leak after peer removal.

## 4. Recoverable peer disconnection and bounded failed recovery (#4)

### Design

Centralize peer lifecycle decisions so `onconnectionstatechange`, `oniceconnectionstatechange`, and the health monitor cannot independently destroy the same peer.

- Treat `disconnected` as transient. Start a per-peer grace timer of 5 seconds and leave the peer and its audio alive. Cancel the timer and reset the recovery counter when the state returns to `connected` or `completed`.
- Treat `failed` as recoverable, but bounded. Perform idempotent cleanup of the failed `RTCPeerConnection`, then attempt at most two recoveries for that participant. Recovery uses ICE restart when the connection remains usable; otherwise it creates a new peer and starts normal offer/answer negotiation.
- Use exponential delays of 1 second and 2 seconds between recovery attempts. Reset the attempt counter only after a stable connected state. After the second failed recovery, remove the peer, release its listeners and tracks, clear its ICE queue, and report the participant as unavailable.
- Treat `closed` as final cleanup unless an explicit, still-valid participant event creates a new peer. Never keep a closed connection in the active map.
- The health monitor reports state and requests recovery through this coordinator. It does not call `removeParticipant` for `disconnected` and does not duplicate an in-flight cleanup or recovery.
- Every peer entry carries a generation token. State callbacks, grace timers, health checks, and recovery completions must verify that token before changing the active map.

### Required behavior

A normal transient `disconnected` interval does not remove audio or the participant. A persistent failure gets bounded cleanup and recovery, with no retry storm, duplicate peer, or stale callback deleting a replacement peer.

## 5. Bounded WebSocket reconnect with rejoin and stale-event guard (#5)

### Design

Restore reconnect as a single state machine in `WebSocketService`, while `RoomComponent` keeps the desired room session until the reconnect budget is exhausted.

- On an unexpected close or transport error, retain the client identifier, room credentials, and local microphone stream. Enter `reconnecting` instead of immediately dropping the current user.
- Schedule at most one reconnect attempt at a time with delays of 1, 2, 4, 8, and 10 seconds, capped at five attempts. Reset the counter only after the new socket opens and the rejoin is acknowledged. Cancel timers on explicit leave or component destruction.
- On each successful socket open, send the same join request used for the original session. Rebuild the server-side participant presence through the normal join response and let the existing participant/offer flow recreate remote peers. Do not report `connected` until the rejoin handshake completes.
- After five failed attempts, emit a terminal connection issue; only then may `dropCurrentUser` remove the call state and navigate away.
- Assign each socket a monotonically increasing generation and keep a reference to the current socket. `open`, `message`, `error`, and `close` handlers must verify both before changing state, dispatching data, or scheduling another attempt. Closing a superseded socket must be silent.
- Prevent parallel reconnect loops. A stale close event cannot reset a successful connection, trigger a second join, or consume another attempt.

### Required behavior

A short WebSocket interruption preserves the room session and rejoins automatically. Backoff is bounded and observable. Exhaustion produces one terminal disconnect path. Events from old sockets cannot alter the current connection or room state.

## 6. Microphone gain readiness, sender replacement, and track cleanup (#8)

### Design

Make the processed microphone track the only track exposed by the ready signal.

- `requestMicrophoneAccess` obtains the raw track, creates the audio graph, connects the gain node to a `MediaStreamDestination`, and verifies that the audio context is running. Set `microphoneGranted` only after the processed track and active `localStream` are ready.
- If gain setup fails, stop and release the raw track and audio nodes, report the microphone error, and do not signal peer creation as ready. A later request may retry from a clean state.
- Store the active microphone track separately from the raw capture track. When the active track changes, snapshot all audio senders from current peer connections and await `replaceTrack(newTrack)` for each sender carrying the old track. New peers must add only the active track.
- Update `localStream` after sender replacement, remove the old track, disconnect obsolete graph nodes, stop the old track, and close an obsolete audio context. Cleanup must be idempotent and must not stop the new track.
- Serialize microphone requests and use a request generation token. If a newer request supersedes an older one, stop the older request's tracks and ignore its completion.
- Listen for `AudioContext.state` changes. Attempt a bounded `resume()` when the context becomes suspended; if it cannot be resumed, report microphone failure and prevent silent processed audio from being presented as healthy.
- Gain slider changes update the existing gain node. They do not create another track or bypass sender replacement.

### Required behavior

Peer creation cannot race ahead of gain setup. Existing senders switch to the processed track, old tracks and graph resources stop, and no stale asynchronous request can replace current media. A suspended audio context cannot silently leave the call with a dead processed track.

## Cross-cutting implementation order

1. Add protocol framing and payload validation on the backend.
2. Add peer generation, ICE queue ownership, and bounded recovery on the frontend.
3. Add WebSocket reconnect state and rejoin handling.
4. Move microphone readiness behind gain setup and add sender replacement and cleanup.
5. Add focused backend and frontend tests for every required behavior, then run the repository's full validation commands before merge.

## Test plan

- Backend: fragmented messages, exact-limit and overflow close behavior, close-frame handling, malformed answer/ICE field types, and valid relay regression.
- Frontend peer service: early ICE preservation and ordered drain, transient disconnected recovery, failed recovery limit, stale peer callback, and queue cleanup.
- Frontend WebSocket service and room: backoff schedule, single reconnect loop, rejoin acknowledgement, attempt exhaustion, stale socket events, and explicit leave.
- Frontend audio service: readiness ordering, sender `replaceTrack`, raw and processed track cleanup, superseded requests, gain changes, and suspended-context handling.

