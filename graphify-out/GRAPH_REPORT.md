# Graph Report - E:\MyApps\Apps\Defender.ChatRoom  (2026-09-06)

## Corpus Check
- Corpus is ~46,882 words - fits in a single context window. You may not need a graph.

## Summary
- 521 nodes · 920 edges · 30 communities (25 shown, 5 thin omitted)
- Extraction: 91% EXTRACTED · 9% INFERRED · 0% AMBIGUOUS · INFERRED: 82 edges (avg confidence: 0.81)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- Backend Room Service & Tests
- Room Component Lifecycle
- UI Sub-Components (Status/Language)
- Angular Dev Dependencies
- Backend Signaling Services & Docs
- Cryptography & Room Reset Tests
- Room State & Passphrase Crypto
- Angular Framework Dependencies
- Frontend TypeScript Config
- Signaling Handler Service
- Audio Service
- Challenge Service & Tests
- Angular Build Options
- WebRTC Peer & Health Services
- Peer Connection Service Methods
- WebSocket Service Methods
- Angular Project Schema
- Angular Serve Configuration
- TypeScript App Config
- Angular Build Configuration
- Health Monitor Methods
- TypeScript Spec Config
- Backend Test Project & NuGet
- Backend Program Entry & Options
- WebSocket Service Test Mocks
- Angular Test/Watch Config
- Production Run Script
- Backend Web Project (csproj)
- Setup Script

## God Nodes (most connected - your core abstractions)
1. `AudioService` - 28 edges
2. `SignalingService` - 24 edges
3. `SignalingHandlerService` - 24 edges
4. `WebSocketService` - 24 edges
5. `Super Detailed Project Guide` - 24 edges
6. `PeerConnectionService` - 22 edges
7. `RoomStateService` - 20 edges
8. `RoomComponent` - 19 edges
9. `SignalingMessage` - 18 edges
10. `compilerOptions` - 17 edges

## Surprising Connections (you probably didn't know these)
- `docker-compose.prod.yml (production)` --semantically_similar_to--> `docker-compose.yml (dev)`  [INFERRED] [semantically similar]
  docker-compose.prod.yml → docker-compose.yml
- `Repository Guidelines (AGENTS.md)` --conceptually_related_to--> `Backend Agent Notes`  [INFERRED]
  AGENTS.md → backend/AGENTS.md
- `Repository Guidelines (AGENTS.md)` --conceptually_related_to--> `Frontend Agent Notes`  [INFERRED]
  AGENTS.md → frontend/AGENTS.md
- `Build Docker Images Workflow` --conceptually_related_to--> `docker-compose.prod.yml (production)`  [INFERRED]
  .github/workflows/build-images.yml → docker-compose.prod.yml
- `Audio Call Room README` --references--> `WebRTC Mesh Topology`  [EXTRACTED]
  README.md → docs/PROJECT_GUIDE.md

## Import Cycles
- None detected.

## Hyperedges (group relationships)
- **Signaling pipeline documentation and code** — docs_documentation_md, docs_project_guide_md, backend_services_signalingservice, backend_services_websockethandlerservice, frontend_src_app_services_peer_connection_service, frontend_src_app_services_signaling_handler_service, frontend_src_app_room_room_component [INFERRED 0.85]

## Communities (30 total, 5 thin omitted)

### Community 0 - "Backend Room Service & Tests"
Cohesion: 0.09
Nodes (22): Fact, RoomServiceTests, Participant, BroadcastService, Dictionary, List, object, RoomService (+14 more)

### Community 1 - "Room Component Lifecycle"
Cohesion: 0.08
Nodes (10): AppComponent, Component, routes, RoomComponent, Component, CustomTranslateLoader, translations, Injectable (+2 more)

### Community 2 - "UI Sub-Components (Status/Language)"
Cohesion: 0.08
Nodes (16): ConnectionQuality, ConnectionStatus, ConnectionStatusComponent, Component, Language, LanguageSelectorComponent, Component, ParticipantComponent (+8 more)

### Community 3 - "Angular Dev Dependencies"
Cohesion: 0.06
Nodes (32): @angular/cli, @angular/compiler-cli, @angular-devkit/build-angular, devDependencies, @angular/cli, @angular/compiler-cli, @angular-devkit/build-angular, jasmine-core (+24 more)

### Community 4 - "Backend Signaling Services & Docs"
Cohesion: 0.12
Nodes (21): Repository Guidelines (AGENTS.md), Backend Agent Notes, Docker Compose Deployment, Fail-fast Room Health Model, Inactivity Timeout / Heartbeat, Deterministic Offerer Selection, Passphrase Challenge-Response Auth, WebRTC Mesh Topology (+13 more)

### Community 5 - "Cryptography & Room Reset Tests"
Cohesion: 0.11
Nodes (16): Fact, CryptographyServiceTests, CryptographyService, RoomOptions, Task, RoomResetHandler, Dictionary, List (+8 more)

### Community 6 - "Room State & Passphrase Crypto"
Cohesion: 0.10
Nodes (6): ParticipantInfo, CryptoService, Injectable, RoomStateService, Injectable, SignalingOutcome

### Community 7 - "Angular Framework Dependencies"
Cohesion: 0.07
Nodes (27): @angular/animations, @angular/common, @angular/compiler, @angular/core, @angular/forms, @angular/platform-browser, @angular/platform-browser-dynamic, @angular/router (+19 more)

### Community 8 - "Frontend TypeScript Config"
Cohesion: 0.08
Nodes (25): angularCompilerOptions, enableI18nLegacyMessageIdFormat, strictInjectionParameters, strictInputAccessModifiers, strictTemplates, compileOnSave, compilerOptions, declaration (+17 more)

### Community 9 - "Signaling Handler Service"
Cohesion: 0.30
Nodes (4): SignalingMessage, SignalingHandlerDeps, SignalingHandlerService, Injectable

### Community 11 - "Challenge Service & Tests"
Cohesion: 0.26
Nodes (5): Fact, ChallengeServiceTests, Dictionary, object, ChallengeService

### Community 12 - "Angular Build Options"
Cohesion: 0.17
Nodes (15): options, assets, browser, index, inlineStyleLanguage, outputPath, polyfills, scripts (+7 more)

### Community 13 - "WebRTC Peer & Health Services"
Cohesion: 0.24
Nodes (6): DEFAULT_ICE_SERVERS, Participant, PendingPeer, ConnectionQuality, ConnectionStatus, WebSocketMessage

### Community 14 - "Peer Connection Service Methods"
Cohesion: 0.19
Nodes (3): getIceServers(), PeerConnectionService, Injectable

### Community 16 - "Angular Project Schema"
Cohesion: 0.15
Nodes (12): prefix, projectType, root, schematics, sourceRoot, newProjectRoot, projects, frontend (+4 more)

### Community 17 - "Angular Serve Configuration"
Cohesion: 0.20
Nodes (10): serve, production, budgets, buildTarget, outputHashing, progress, watch, builder (+2 more)

### Community 18 - "TypeScript App Config"
Cohesion: 0.20
Nodes (9): compilerOptions, outDir, types, extends, files, include, ./tsconfig.json, src/**/*.d.ts (+1 more)

### Community 19 - "Angular Build Configuration"
Cohesion: 0.22
Nodes (9): build, builder, configurations, defaultConfiguration, development, buildTarget, extractLicenses, optimization (+1 more)

### Community 21 - "TypeScript Spec Config"
Cohesion: 0.22
Nodes (8): compilerOptions, outDir, types, extends, include, ./tsconfig.json, jasmine, src/**/*.spec.ts

### Community 22 - "Backend Test Project & NuGet"
Cohesion: 0.29
Nodes (7): Defender.ChatRoom.Tests, net8.0, Microsoft.NET.Test.Sdk (17.11.1), Moq (4.20.72), xunit (2.9.2), xunit.runner.visualstudio (2.8.2), Microsoft.NET.Sdk

### Community 23 - "Backend Program Entry & Options"
Cohesion: 0.25
Nodes (5): Task, Program, string, RoomOptions, Defender.ChatRoom

### Community 25 - "Angular Test/Watch Config"
Cohesion: 0.33
Nodes (6): test, watch, architect, builder, configurations, watch

### Community 26 - "Production Run Script"
Cohesion: 0.50
Nodes (3): IMAGE_TAG, REPOSITORY_OWNER, run-prod.sh script

### Community 27 - "Backend Web Project (csproj)"
Cohesion: 0.67
Nodes (3): Defender.ChatRoom, net8.0, Microsoft.NET.Sdk.Web

## Knowledge Gaps
- **120 isolated node(s):** `net8.0`, `Microsoft.NET.Test.Sdk (17.11.1)`, `xunit (2.9.2)`, `xunit.runner.visualstudio (2.8.2)`, `Moq (4.20.72)` (+115 more)
  These have ≤1 connection - possible missing edges or undocumented components.
- **5 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `Super Detailed Project Guide` connect `Backend Signaling Services & Docs` to `Room Component Lifecycle`, `UI Sub-Components (Status/Language)`, `Cryptography & Room Reset Tests`, `Room State & Passphrase Crypto`, `Challenge Service & Tests`, `WebRTC Peer & Health Services`?**
  _High betweenness centrality (0.159) - this node is a cross-community bridge._
- **Why does `Project Documentation (Architecture & Flows)` connect `Backend Signaling Services & Docs` to `Room Component Lifecycle`, `UI Sub-Components (Status/Language)`, `Cryptography & Room Reset Tests`, `Room State & Passphrase Crypto`, `WebRTC Peer & Health Services`?**
  _High betweenness centrality (0.057) - this node is a cross-community bridge._
- **Why does `SignalingService` connect `Backend Room Service & Tests` to `Challenge Service & Tests`, `Backend Signaling Services & Docs`, `Cryptography & Room Reset Tests`?**
  _High betweenness centrality (0.056) - this node is a cross-community bridge._
- **What connects `net8.0`, `Microsoft.NET.Test.Sdk (17.11.1)`, `xunit (2.9.2)` to the rest of the system?**
  _120 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `Backend Room Service & Tests` be split into smaller, more focused modules?**
  _Cohesion score 0.09351256575102279 - nodes in this community are weakly interconnected._
- **Should `Room Component Lifecycle` be split into smaller, more focused modules?**
  _Cohesion score 0.08408408408408409 - nodes in this community are weakly interconnected._
- **Should `UI Sub-Components (Status/Language)` be split into smaller, more focused modules?**
  _Cohesion score 0.07507507507507508 - nodes in this community are weakly interconnected._