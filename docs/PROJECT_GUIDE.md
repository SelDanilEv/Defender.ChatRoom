# Defender.ChatRoom — Super Detailed Project Guide

This guide provides comprehensive documentation to help AI assistants and developers quickly understand and extend the project. Use it as the primary reference for future tasks.

---

## Table of Contents

1. [Project Summary](#1-project-summary)
2. [Repository Structure](#2-repository-structure)
3. [Tech Stack & Versions](#3-tech-stack--versions)
4. [Backend Deep Dive](#4-backend-deep-dive)
5. [Frontend Deep Dive](#5-frontend-deep-dive)
6. [WebSocket Signaling Protocol](#6-websocket-signaling-protocol)
7. [Passphrase Authentication Flow](#7-passphrase-authentication-flow)
8. [WebRTC Mesh Architecture](#8-webrtc-mesh-architecture)
9. [Configuration Reference](#9-configuration-reference)
10. [Deployment & CI/CD](#10-deployment--cicd)
11. [Testing](#11-testing)
12. [Common Task Locations](#12-common-task-locations)
13. [Known Limitations & Design Decisions](#13-known-limitations--design-decisions)
14. [File-by-File Reference](#14-file-by-file-reference)

---

## 1. Project Summary

**Defender.ChatRoom** is a minimal, self-hosted **audio-only group call** web application.

| Aspect | Details |
|--------|---------|
| **Purpose** | Single shared room for audio-only group calls |
| **Topology** | WebRTC mesh (each participant connects directly to every other) |
| **Signaling** | JSON over WebSocket at `/ws` |
| **State** | Fully in-memory; no database |
| **Auth** | Optional passphrase (challenge/response with SHA-256) |
| **Scalability** | ~10 participants due to mesh (N² connections) |

---

## 2. Repository Structure

```
Defender.ChatRoom/
├── .github/workflows/
│   └── build-images.yml          # Docker image build & push (manual trigger)
├── backend/
│   ├── Defender.ChatRoom.csproj # .NET 8 web project
│   ├── Defender.ChatRoom.sln    # Solution file
│   ├── Program.cs               # Entry: /ws WebSocket, /reset HTTP
│   ├── RoomOptions.cs           # Room config model
│   ├── appsettings.json        # Default config
│   ├── Models/
│   │   └── Participant.cs       # Participant model
│   ├── Services/
│   │   ├── ChallengeService.cs      # One-time passphrase challenges
│   │   ├── CryptographyService.cs   # SHA-256 hashing
│   │   ├── RoomService.cs           # In-memory participant roster
│   │   ├── SignalingService.cs      # Message routing & handlers
│   │   ├── WebSocketConnectionService.cs  # connectionId → WebSocket map
│   │   ├── WebSocketHandlerService.cs     # Receive loop, ping, inactivity
│   │   └── WebSocketMessageService.cs      # JSON send helper
│   ├── Defender.ChatRoom.Tests/   # xUnit tests
│   └── Dockerfile
├── frontend/
│   ├── package.json
│   ├── angular.json
│   ├── src/app/
│   │   ├── app.component.ts
│   │   ├── app.routes.ts
│   │   ├── welcome/welcome.component.ts
│   │   ├── room/room.component.ts
│   │   ├── components/
│   │   │   ├── participant/participant.component.ts
│   │   │   ├── room-controls/room-controls.component.ts
│   │   │   ├── connection-status/connection-status.component.ts
│   │   │   └── language-selector/language-selector.component.ts
│   │   └── services/
│   │       ├── websocket.service.ts
│   │       ├── peer-connection.service.ts
│   │       ├── audio.service.ts
│   │       ├── room-state.service.ts
│   │       ├── client-id.service.ts
│   │       ├── health-monitor.service.ts
│   │       └── translation-loader.service.ts
│   ├── nginx.conf
│   └── Dockerfile
├── docker-compose.yml           # Local dev: build from source
├── docker-compose.prod.yml      # Production: pull images from registry
├── docs/
│   ├── DOCUMENTATION.md         # Architecture & flows (mermaid diagrams)
│   ├── IMPLEMENTATION_GAPS.md   # Historical gap list (mostly resolved)
│   └── PROJECT_GUIDE.md        # This file
├── scripts/
│   ├── setup.sh
│   └── run-prod.sh
└── README.md
```

---

## 3. Tech Stack & Versions

| Component | Technology | Version |
|-----------|------------|---------|
| Backend | .NET | 8.0 |
| Frontend | Angular | 21.x |
| Frontend | TypeScript | 5.9.x |
| Frontend | @ngx-translate/core | 15.x |
| Backend container | mcr.microsoft.com/dotnet/aspnet | 8.0 |
| Frontend container | Node (build) | 20-alpine |
| Frontend container | Nginx (runtime) | alpine |
| Tests (backend) | xUnit | (default .NET) |
| Tests (frontend) | Karma + Jasmine | 5.x |

---

## 4. Backend Deep Dive

### 4.1 Program.cs — Entry Points

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/ws` | WebSocket | Main signaling; accepts `?clientId=...` (optional) |
| `/reset` | GET, POST | Disconnects all clients and clears room; requires passphrase |

**WebSocket connection flow:**
1. Accept WebSocket; get or generate `clientId` from query.
2. If an existing connection has the same `clientId`, the newest connection wins:
   `CloseReplacedConnectionAsync` closes the old socket with status `4001` (bounded timeout) and runs
   identity-aware cleanup for that exact socket.
3. Add the new socket to `WebSocketConnectionService`.
4. Send `challenge` if `Room.Passphrase` is set.
5. Run `WebSocketHandlerService.HandleWebSocketAsync(clientId, socket)`.
6. On exit (close/error), run `CleanupConnection(clientId, socket)`; a superseded socket cannot remove
   the replacement connection or participant.

**/reset flow:**
- Requires `Room.Passphrase` to be configured
- Passphrase via query `?passphrase=...` or JSON body `{ "passphrase": "..." }`
- Compares SHA-256 of provided vs configured passphrase
- Sends `kicked` (reason: `room_reset`) to all clients, then clears room

### 4.2 Service Dependencies (DI)

```text
Singleton:
  RoomService
  WebSocketConnectionService
  ChallengeService
  CryptographyService
  WebSocketMessageService

Scoped (per request/connection):
  SignalingService
  WebSocketHandlerService
```

### 4.3 RoomService

- Thread-safe dictionary: `connectionId → Participant`
- `Participant`: Id, Name, LastSeen, Muted
- Key methods: `AddParticipant`, `RemoveParticipant`, `GetParticipant`, `GetAllParticipantsExcept`, `UpdateLastSeen`, `UpdateMuteState`, `ClearAllParticipants`

### 4.4 WebSocketConnectionService

- Maps `connectionId` → `WebSocket`
- Thread-safe; used to send messages to specific clients
- `GetConnection`, `GetAllConnectionsExcept`, `AddConnection`, `RemoveConnection`

### 4.5 WebSocketHandlerService

- `HandleWebSocketAsync` reads one complete WebSocket message at a time. It uses a reusable transport
  buffer plus a per-message accumulator, counts bytes, and allows at most `MaxMessageBytes` (64 KiB).
- Complete text is decoded with strict UTF-8 and passed once to `SignalingService.ProcessMessageAsync`.
  Overflow closes with WebSocket status `MessageTooBig` (1009) before dispatch. Binary frames receive an
  error message and are not parsed as JSON; the connection remains available for later text frames.
  Close frames never enter JSON parsing.
- Ping task sends raw `ping` through the serialized `WebSocketMessageService` path every
  `HeartbeatSeconds` (capped at 60); client must reply `pong`.
- Inactivity check: if `LastSeen` is older than `InactivityMinutes`, sends `kicked` and closes connection.
- `CleanupConnection(clientId, socket)` removes only the currently registered socket and releases
  connection state. After an abrupt loss, or any client close status other than 1000/1001 (including a
  `4001` replacement), the participant stays in the room for `Room:DisconnectGraceSeconds` (default 45)
  with no broadcast. Close 1000/1001, `leave`, inactivity kick and room reset remove it at once. If the
  grace expires without a completed join, the server broadcasts `participant-left` with reason
  `disconnect`. A second loss before a completed join does not extend the deadline.

### 4.6 SignalingService — Message Handlers

For `answer` and `ice`, `ProcessMessageAsync(connectionId, senderSocket, message)` validates required
non-empty JSON strings before target lookup or relay. `answer` requires non-empty `toId` and `sdp`;
`ice` requires non-empty `toId` and a string `candidate`, with an explicitly present empty candidate
reserved for end-of-candidates. Invalid payloads return category-specific client errors and do not
trigger target lookup or relay.

| type | Handler | Notes |
|------|----------|-------|
| `join` | HandleJoinAsync | Rejects outdated clients (`protocol` < `MinimumClientProtocol`), rejects if passphrase configured |
| `join-response` | HandleJoinResponseAsync | Rejects outdated clients, validates challenge response; then CompleteJoinAsync |
| `leave` | HandleLeave | Remove from room, broadcast participant-left |
| `heartbeat` | — | Updates LastSeen |
| `mute` | HandleMuteAsync | Updates mute state, broadcasts participant-mute |
| `offer` | HandleOfferAsync | Relays to toId with fromId, name, muted, sdp |
| `answer` | HandleAnswerAsync | Validates `toId` and `sdp`, then relays to `toId` |
| `ice` | HandleIceAsync | Validates `toId` and `candidate`, then relays to `toId` |

Error responses: `{ type: "error", message: "..." }` for invalid JSON, missing type, unknown type, processing errors.

### 4.7 ChallengeService

- Per-connection one-time challenges for passphrase auth
- `GenerateAndStoreChallenge(connectionId)` → 32-char hex string
- `GetChallenge`, `RemoveChallenge` used by SignalingService

### 4.8 CryptographyService

- `ComputeSha256Hash(input)` → hex string (lowercase)
- Used for passphrase hashing and challenge response validation

---

## 5. Frontend Deep Dive

### 5.1 Routing

| Path | Component |
|------|------------|
| `''` | WelcomeComponent |
| `'room'` | RoomComponent |

### 5.2 WelcomeComponent

- Form: display name, passphrase
- On submit: navigates to `/room` with `history.state = { displayName, passphrase }`
- Shows error/info from `history.state.message` (e.g. after kick)

### 5.3 RoomComponent — Lifecycle

1. **ngOnInit**: Initialize RoomStateService from `history.state`, cleanup peers, connect WebSocket, request mic (if permission already granted), start local track monitoring
2. **messageSubscription**: Plain RxJS subscription to `WebSocketService.messages$`; every message → `onSignalingMessage` in arrival order. Do not route messages through a signal/effect: the app is zoneless, so bursts (offer + ICE) coalesce into the last value and the offer is lost.
3. **microphoneEffect**: When mic granted + WS connected + not processing join:
   - If awaiting challenge → `sendJoinResponse()`
   - Else → `sendJoinMessage()`
   - Start heartbeat, activity tracking, health monitor
4. **ngOnDestroy**: cleanup (disconnect, peer cleanup, audio cleanup)

### 5.4 Key Frontend Services

| Service | Responsibility |
|---------|----------------|
| **ClientIdService** | Persists clientId in localStorage; UUID v4 format |
| **WebSocketService** | Connect, send, `messages$` Subject, bounded reconnect/rejoin state machine, heartbeat, activity tracking, message queue |
| **RoomStateService** | displayName, passphrase, selfId, challenge, awaitingChallenge, isLeaving, errorMessage; `sha256()` for passphrase |
| **AudioService** | getUserMedia, mute toggle, volume, mic level, localStream; optionally uses AudioContext for gain |
| **PeerConnectionService** | One RTCPeerConnection per remote participant; offer/answer/ICE; participant list with audioElement |
| **HealthMonitorService** | 3-second health checks; `startMonitoring()`, `stopMonitoring()`, `localIssue`, and peer recovery requests |

### 5.5 WebSocketService Details

- **Local dev**: `ws://localhost:8080/ws` when `port === '4200'`.
- **Docker/prod**: Same host, `/ws` path.
- **Reconnect**: one timer at a time, delays 1, 2, 4, 8 s and then 10 s repeated: 14 attempts, about
  115 s of waiting, then `room.failedToReconnect`. A socket still `CONNECTING` after 10 s is abandoned as
  a failed attempt. The `online` event and the page becoming visible run a pending retry at once without
  using up an attempt. Sockets the client abandons close with `4000`, so the server applies its grace.
  `WebSocketService` retains session intent and stable client ID. `RoomComponent` and
  `RoomStateService` retain room credentials, while `AudioService` retains the active local audio
  stream during unexpected loss.
- **Rejoin**: replacement socket emits read-only `rejoinRequired$`; status remains `reconnecting` until
  the room join flow receives `joined` and calls `acknowledgeRejoin()`. `terminalIssue$` emits once after
  exhaustion. Explicit disconnect cancels timers and suppresses stale socket events through a generation
  guard.
- **Session resume**: a page that already completed a join keeps its `selfId` and live peers
  (`connectionState` connected, ICE connected or completed, `signalingState` stable) and removes the rest.
  Its `join` / `join-response` add `resume: true`, `livePeers` and `dropInfo`. On `joined` with
  `resumed: true` it keeps peers, refreshes mute, removes absent ones and creates missing ones; with
  `resumed: false` it removes all peers first. On `participant-resumed` it keeps the peer only if
  `livePeers` contains its own id and the peer is live, otherwise recreates it and offers if listed, or
  if its id is lower. An offer with a different DTLS fingerprint replaces the peer. When
  two offers cross, the one from the lower id wins and the lower id ignores the other. The
  description JSON of an offer carries `offerId`, its answer echoes it, and an answer to an earlier offer is
  dropped.
- **Drop measurement**: `DropMonitorService` collects `dropInfo` from the loss until the rejoin is
  acknowledged: first close code, seconds down, offline seen, page hidden, largest 1 s timer gap, network
  type before and after (`unknown` without `navigator.connection`).
- **Replaced session**: close code `4001` (`SESSION_REPLACED_CLOSE_CODE`) means another tab with the
  same client ID connected. The session stops for good without reconnecting, `terminalIssue$` emits
  `room.openedInAnotherTab`, and `RoomComponent` returns to the welcome page.
- **Connection quality**: opens reset quality to `good`; transport errors set quality to `poor`.
- **Message queue**: up to 100 messages when disconnected; bounded flush runs after socket open and
  rejoin state remains explicit.

### 5.6 PeerConnectionService — WebRTC

- **STUN**: `stun:stun.l.google.com:19302`.
- **Offerer selection**: `selfId < participantId` (string comparison).
- **ICE queues**: `handleIce` owns a queue per remote participant. `drainIceQueue` waits for the
  description prerequisite, preserves arrival order, serializes concurrent drains, retains failed
  candidates for bounded retry, and checks peer generation before applying candidates.
- **Recovery**: `requestRecovery(remoteId)` coordinates peer lifecycle. `disconnected` gets a 5-second
  grace period. Failed peers use at most two rebuild or ICE-restart attempts with 1-second and 2-second
  delays, then are removed with queue and listener cleanup. The peer state handler performs final
  cleanup for `closed`; `HealthMonitorService` requests recovery for failed or closed health states.
- **Audio**: creates `<audio>` element, autoplay, appends to body. New peers add active processed mic
  track only.
- **Track swap**: `replaceLocalTrack(previousTrack, nextTrack)` snapshots matching senders and awaits
  `replaceTrack(nextTrack)` for every sender before old-track cleanup.
- **Volume**: applied to each participant's `audioElement.volume`.

### 5.7 HealthMonitorService

- Checks every 3s: WebSocket, local audio track, peer connections, and `AudioContext` after
  `startMonitoring()`; `stopMonitoring()` clears the timer and local issue.
- A `reconnecting` WebSocket is monitored without ejecting the room. Failed or closed peers call
  `PeerConnectionService.requestRecovery`; transient `disconnected` peers remain alive during grace.
- `localIssue` reports terminal local conditions such as disconnected WebSocket or ended microphone
  track. Peer recovery requests are sent through `PeerConnectionService.requestRecovery`.

### 5.8 AudioService

- Raw capture track `mute`/`unmute` toggles `microphoneSuspended$` only; resources stay allocated and
  `HealthMonitorService` skips the track check while suspended.
- On a recoverable raw `ended` (Android and iOS direct capture), `RoomComponent` re-requests the
  microphone immediately, including while hidden, retrying after 2s, 4s, 8s, 16s and 30s and on every
  return to visible. A rejoin during the interruption sends a muted join; peers arriving meanwhile stay
  pending until recovery. `RoomComponent` also sets Media Session metadata while in the room and logs
  `[mic]` diagnostics.

- `requestMicrophoneAccess()` creates raw capture, gain graph, and `MediaStreamDestination` before
  setting `microphoneGranted$`.
- Readiness requires processed destination track, active local stream, gain node, and running
  `AudioContext`. The raw capture stream stays private and live as gain-graph input. The public local
  stream contains destination output only. Existing senders are updated through `replaceLocalTrack`.
  Cleanup stops both tracks, releases graph resources, and is idempotent. Requests are generation-guarded,
  and suspended contexts fail readiness after bounded resume attempts.
- `setMicLevel` updates current `GainNode.gain`; it does not create another track.

### 5.9 i18n

- **CustomTranslateLoader**: Inline translations in `translation-loader.service.ts`
- **Languages**: `en`, `ru`, `bl` (Belarusian)
- **Persistence**: `localStorage.language`

---

## 6. WebSocket Signaling Protocol

All messages are JSON with `type` field.

### Client → Server

| type | Fields | Purpose |
|-----|--------|---------|
| join | name?, muted?, protocol, resume?, livePeers?, dropInfo? | Join (no passphrase) |
| join-response | name?, muted?, protocol, response, resume?, livePeers?, dropInfo? | Join with passphrase proof |
| leave | — | Leave room |
| heartbeat | — | Keep-alive |
| mute | muted | Update mute state |
| offer | toId, sdp | WebRTC offer |
| answer | toId, sdp | WebRTC answer |
| ice | toId, candidate | ICE candidate |

### Server → Client

| type | Fields | Purpose |
|-----|--------|---------|
| challenge | challenge | One-time challenge (passphrase mode) |
| joined | selfId, participants[], resumed | Join confirmed; `resumed` is true when the grace-held session continued |
| join-error | message, code? | Invalid join; `code: "client-outdated"` makes the client reload once to fetch the new bundle |
| participant-joined | id, name, muted | New participant |
| participant-resumed | id, name, muted, livePeers[] | A participant returned within the grace period; sent to others before its `joined` |
| participant-left | id, reason | Someone left (reason: left, disconnect, reconnected) |
| participant-mute | id, muted | Mute change |
| offer | fromId, name?, muted?, sdp | Incoming offer |
| answer | fromId, sdp | Incoming answer |
| ice | fromId, candidate | ICE candidate |
| kicked | reason | Kicked (inactivity, room_reset) |

**Client protocol gate**: a browser tab opened before a deploy keeps running the old bundle. The client
sends `protocol` (`SIGNALING_PROTOCOL_VERSION` in `frontend/src/app/models/signaling.ts`) with `join` and
`join-response`; the backend rejects anything below `SignalingService.MinimumClientProtocol` with
`join-error` `code: "client-outdated"`, and the client reloads once (`AppReloadService`). Bump both
constants together when a client-side signaling fix must not coexist with older tabs.
| error | message | Generic error |

### Raw Protocol

- Server sends `ping`; client must reply `pong` (plain text, not JSON).

---

## 7. Passphrase Authentication Flow

1. Server has `Room.Passphrase` set.
2. Client connects; server sends `challenge` with 32-char hex.
3. Client stores challenge; `RoomStateService.setAwaitingChallenge(true)`.
4. Client computes: `response = SHA256(SHA256(passphrase) + challenge)`.
5. Client sends `join-response` with `name`, `muted`, `response`.
6. Server checks: `SHA256(roomPassphraseHash + challenge) === response`.
7. If valid: `CompleteJoinAsync`; else: `join-error` and close.

---

## 8. WebRTC Mesh Architecture

- Each participant has N-1 peer connections (one per other participant).
- Offerer = participant with lexicographically smaller ID.
- Signaling: offer/answer/ICE relayed by server via `toId`/`fromId`.
- Audio flows peer-to-peer; server does not see media.

### STUN Configuration

- Frontend: `peer-connection.service.ts` — `stun:stun.l.google.com:19302`
- No TURN server by default (NAT traversal may fail in restrictive networks).

---

## 9. Configuration Reference

### appsettings.json

```json
{
  "Room": {
    "Passphrase": "",
    "InactivityMinutes": 15,
    "HeartbeatSeconds": 30,
    "DisconnectGraceSeconds": 45
  }
}
```

### Environment Variables

| Variable | Maps to | Default |
|----------|---------|---------|
| Room__Passphrase | Room.Passphrase | (empty) |
| Room__InactivityMinutes | Room.InactivityMinutes | 15 |
| Room__HeartbeatSeconds | Room.HeartbeatSeconds | 30 |
| Room__DisconnectGraceSeconds | Room.DisconnectGraceSeconds | 45 |
| ROOM_PASSPHRASE | (legacy) | — |
| INACTIVITY_MINUTES | (legacy) | 15 |
| HEARTBEAT_SECONDS | (legacy) | 30 |
| ASPNETCORE_URLS | Backend binding | http://0.0.0.0:8080 |

---

## 10. Deployment & CI/CD

### Docker

- **backend**: .NET 8 runtime; listens on 8080
- **frontend**: Nginx; serves static files; proxies `/ws` and `/reset` to `backend:8080`
- **Port**: 8083 (host) → 80 (frontend container)

### docker-compose.yml (dev)

- Builds from source
- Backend and frontend built locally

### docker-compose.prod.yml

- Uses pre-built images: `defendersd/defender-chatroom-backend:latest`, `defendersd/defender-chatroom-frontend:latest`

### GitHub Workflow

- **File**: `.github/workflows/build-images.yml`
- **Trigger**: `workflow_dispatch` (manual)
- **Input**: `push_to_registry` (true/false)
- **Output**: Images tagged `YYYYMMDD-<run_number>` and `latest`
- **Registry**: Docker Hub `defendersd/defender-chatroom-*`

---

## 11. Testing

### Backend (xUnit)

- **Location**: `backend/Defender.ChatRoom.Tests/`.
- **Normal run**: `dotnet restore backend/Defender.ChatRoom.sln`,
  `dotnet build backend/Defender.ChatRoom.sln`, then
  `dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj`.
- **Recursive artifact workaround**: if pre-existing ignored `bin/obj` recursion causes `MSB3030`, use
  an isolated temporary output root:
  `dotnet restore backend/Defender.ChatRoom.sln --artifacts-path <temp>`;
  `dotnet build backend/Defender.ChatRoom.sln --no-restore --artifacts-path <temp>`;
  `dotnet test backend/Defender.ChatRoom.Tests/Defender.ChatRoom.Tests.csproj --no-build --no-restore --artifacts-path <temp>`.
- **Task 6 proof**: isolated restore passed, solution build passed with 0 warnings and 0 errors, and
  the full backend suite passed 72 tests.

### Frontend (Karma + Jasmine)

- **Install**: `npm ci` from `frontend/`.
- **Build**: `npm run build`.
- **Tests**: `npm test -- --watch=false --browsers=ChromeHeadless`.
- **Task 6 proof**: `npm ci` completed, production build passed, and ChromeHeadless executed 82 tests
  with `TOTAL: 82 SUCCESS`.

---

## 12. Common Task Locations

| Task | Where to Look |
|------|---------------|
| Add new WebSocket message type | Backend: SignalingService.ProcessMessageAsync; Frontend: SignalingHandlerService.handleMessage |
| Change passphrase logic | Backend: SignalingService (HandleJoinResponseAsync, SendChallengeAsync), ChallengeService, CryptographyService; Frontend: RoomStateService.sha256, RoomComponent.sendJoinResponse |
| Change inactivity/timeout | Backend: RoomOptions, WebSocketHandlerService (ping loop); Frontend: WebSocketService (heartbeat, connection monitoring) |
| Change STUN/TURN | Frontend: peer-connection.service.ts — `DEFAULT_ICE_SERVERS`, `getIceServers()`. Add TURN via `window.__TURN_CONFIG__` before bootstrap (e.g. in index.html). |
| Add translation key | Frontend: translation-loader.service.ts (translations object); use `{{ 'key' \| translate }}` |
| Add new route | Frontend: app.routes.ts |
| Change nginx proxy | Frontend: nginx.conf |
| Reset endpoint behavior | Backend: Program.cs (`/reset` map) |
| Participant list / roster | Backend: RoomService; Frontend: PeerConnectionService.participants$ |

---

## 13. Known Limitations & Design Decisions

- **Mesh**: ~10 participants; N² peer connections.
- **No persistence**: All state in memory; restart clears everything.
- **No user accounts**: Optional passphrase only.
- **Audio only**: No video, screen share, or chat.
- **HTTP on localhost**: getUserMedia works over HTTP on localhost; HTTPS needed for non-localhost.
- **ClientId reuse**: One connection per clientId (shared by all tabs of a browser). The newest wins; the replaced socket is closed with `4001` and that tab does not reconnect.
- **Offerer by ID**: Deterministic offerer selection avoids duplicate offers.
- **TURN for restrictive networks**: Default is dual STUN. For corporate/symmetric NAT, set `window.__TURN_CONFIG__ = [{ urls: 'turn:host:port', username: '...', credential: '...' }]` before app loads.

---

## 14. File-by-File Reference

### Backend

| File | Purpose |
|------|---------|
| Program.cs | WebSocket accept, /reset, DI wiring, config loading |
| RoomOptions.cs | Room.Passphrase, InactivityMinutes, HeartbeatSeconds, DisconnectGraceSeconds |
| Models/Participant.cs | Id, Name, LastSeen, Muted |
| Services/SignalingService.cs | ProcessMessageAsync, join/leave/mute/offer/answer/ice, challenge |
| Services/BroadcastService.cs | Broadcast to room participants |
| Services/RoomResetHandler.cs | /reset endpoint logic |
| Services/RoomService.cs | Participant CRUD, thread-safe |
| Services/WebSocketConnectionService.cs | connectionId → WebSocket map |
| Services/WebSocketHandlerService.cs | Receive loop, ping, inactivity, CleanupConnection |
| Services/WebSocketMessageService.cs | Serialize and send JSON |
| Services/ChallengeService.cs | Generate, get, remove challenge |
| Services/CryptographyService.cs | SHA-256 |

### Frontend

| File | Purpose |
|------|---------|
| main.ts | Bootstrap, router, TranslateModule |
| app.component.ts | Router outlet |
| app.routes.ts | '', 'room' |
| models/signaling.ts | SignalingMessage, ParticipantInfo types |
| welcome/welcome.component.ts | Form, navigate to room |
| room/room.component.ts | Room UI, orchestrates services |
| room/room.component.html | Room template |
| services/websocket.service.ts | Connect, send, messages$, reconnect, heartbeat |
| services/drop-monitor.service.ts | Measures a connection loss for `dropInfo` |
| services/peer-connection.service.ts | RTCPeerConnection, offer/answer/ICE, participants |
| services/peer-orchestrator.service.ts | Peer creation with pending/processing queue |
| services/signaling-handler.service.ts | Handles all signaling message types |
| services/audio.service.ts | Microphone, mute, volume, mic level |
| services/room-state.service.ts | displayName, passphrase, selfId, challenge |
| services/client-id.service.ts | localStorage clientId |
| services/crypto.service.ts | SHA-256 hashing for passphrase |
| services/health-monitor.service.ts | Health checks, recovery |
| services/translation-loader.service.ts | en, ru, bl translations |
| components/participant.component.ts | Participant card |
| components/room-controls.component.ts | Mute, volume, mic level, leave |
| components/connection-status.component.ts | Connection/reconnect status |
| components/language-selector.component.ts | en/ru/bl selector |
| nginx.conf | SPA, /ws, /reset proxy |

---

**End of guide.** Use this document in conjunction with `docs/DOCUMENTATION.md` for architecture diagrams and sequence flows.
