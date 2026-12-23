# Visual instruction coordination

The visual workflow is coordinated server-side and does not add a transcript
Socket.IO or HTTP endpoint. `server/services/transcriptInstructionBridge.js`
owns one server-wide subscription to finalized transcripts and serializes
them by session before calling `processTranscript(transcript)` on the internal
coordinator exported by `services/instructionWorkflow.js`. It accepts the
existing `transcriptHandler` input shape only while the matching room is
active.

The coordinator uses the existing transcript result's `sessionId` and
`instructionId` to track one active visual instruction per room. It calls
`visualMatchingService.matchVisualInstruction()` only for a valid `MATCH`.
The same recognition result is published to the instruction TTS service with
the same `instructionId`, `transcriptIds`, and text. A replacement ID is
passed only when the previous TTS instruction remains active; canceled
instructions are not treated as active replacements. No second instruction
detector should process the same transcript.
No-match and model errors do not display media or stop room/audio handling.
Late results are discarded if the active instruction has changed or the room
has been cleaned up.

## Modes and dispatcher controls

The default mode is `controlled`. Automatic mode is disabled unless the server
is explicitly configured with `VISUAL_DEMO_MODE=true`; leave it unset or set it
to any other value outside demo deployments. Only a connected, authenticated
`dispatcher` may use these events:

- `visual:mode:get` — acknowledgement with the current mode.
- `visual:mode:set` — `{ "mode": "automatic" | "controlled" }`.
- `visual:approve` — `{ "instructionId": "..." }`, only for the current
  pending proposal in controlled mode.
- `visual:cancel` — `{ "instructionId": "..." }`, clears the current
  visualization and suppresses it for that instruction.

Controlled mode sends `visual:proposal` to the dispatcher and sends
`visual:display` to the citizen only after approval. Automatic mode sends the
same `visual:proposal` to the dispatcher for preview/cancellation and sends
`visual:display` to the citizen without requiring approval only for catalog
items with `requiresDispatcherApproval: false`. Items marked as requiring
approval stay pending until the dispatcher approves them, including in
automatic mode. Both payloads preserve the media match fields and include the
recognized `text`. External links are always dispatcher-gated, and their
`linkDetails` and safety metadata remain in the proposal and display payload.
Per-item notes, display warnings, usage restrictions, and playback metadata are
also forwarded to the client; notes and restrictions are shown with the visual.
A new instruction clears the previous visualization.

The server validates each match's `medicalReviewStatus` and
`requiresDispatcherApproval` before publishing it. Unreviewed medical
prototypes and reference-checked-but-not-clinically-approved medical visuals
are blocked by default. A designated prototype deployment may set
`VISUAL_PROTOTYPE_DEMO_MODE=true`; this permits them only in controlled mode,
where a dispatcher must approve them. The dispatcher proposal and citizen
display include a prominent warning that the visual is not clinically approved
and for demonstration only. Medical prototype visuals are never displayed in
automatic mode. The matcher excludes local catalog items whose media files are missing and
logs their IDs. It refreshes its asynchronous media snapshot at most one second
after a change, rather than synchronously probing every media file on each
match. Catalog `doNotMatch` phrases exclude a candidate before ranking;
ambiguous remaining candidates still fail closed at the configured margin.
Catalog records whose media files are missing are retained in
`server/data/deferredMediaCatalog.json` for metadata preservation, but only
`server/data/mediaCatalog.json` is loaded by the matcher. Re-add deferred items
only after their local media files are present and catalog integrity checks pass.
Items marked `demoOnly` are not indexed unless
`VISUAL_PROTOTYPE_DEMO_MODE=true`. Animation `recommendedPlayMode` metadata is
preserved through the visual payload; SVG assets retain their native playback
timing in the existing image viewer. The standalone `/api/visual-matching` route has no
dispatcher approval step, so it only returns non-medical items that do not
require dispatcher approval.

The dispatcher also receives `visual:no-match` or `visual:unavailable` with
`{ "sessionId": "...", "instructionId": "..." }` when the current instruction
has no valid visual match or the matching service fails. These events do not
affect the call.

A temporary participant disconnect clears visual state and invalidates pending
results without clearing transcript or conversation history. The same active
`instructionId` is not replayed after reconnect; a new instruction can be
processed normally. Ending a room drains finalized transcript work within a
bounded period, then clears the coordinator, transcription, translation, and
TTS state. If every participant stays disconnected through the configured
reconnection grace period, session cleanup ends the room as well. Repeating a
canceled instruction does not show it again; a new `instructionId` starts a
new proposal.

Visual matching does not synthesize or play TTS. Automatic visual mode never
approves TTS; instruction speech still requires the existing dispatcher
approval. Canceling or replacing an instruction clears its visual and TTS
state. Room controls and PCM use the existing Socket.IO connection, and the
transcript socket receives a server-derived identity only after authenticated
room join. Transcript content cannot be submitted through a client socket
control.
