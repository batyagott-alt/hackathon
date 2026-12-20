# Instruction and Media Integration

## Responsibilities

`handleTranscript(transcript)` analyzes the conversation history with one
Adaption API call. The selected model extracts the latest active, explicit
dispatcher instruction and may select a matching ID from the supplied media
catalog. The AI service validates that the instruction is grounded in
dispatcher speech; the media catalog service validates the selected ID and
resolves its media URL and type.

E5 remains available as a standalone service and in its unit tests, but it is
not used by the active server route or transcript handling flow. A media
recommendation is never an approval: the caller must wait for the dispatcher
approval event before displaying it. The citizen-page approval button is only a
local demo simulation, not the production approval mechanism.

## Transcript input from developer 2

`handleTranscript(transcript)` accepts one transcript event with this shape:

```json
{
  "sessionId": "session-123",
  "transcriptId": "transcript-456",
  "speaker": "dispatcher",
  "text": "Please raise your hand.",
  "language": "en",
  "isFinal": true,
  "speechFinal": true,
  "confidence": 0.97,
  "timestamp": "2025-03-08T12:00:00.000Z"
}
```

Every finalized event (`isFinal: true`), including an empty speech-endpoint
event, must include a non-empty, stable, unique `transcriptId`. Resent events
must keep the same ID. The `speaker` must be `dispatcher` or `citizen`.
`text` is the recognized segment, `language` is its language code, and
`confidence` is either `null` or a number from 0 to 1. `timestamp` may be a
non-empty string or a finite number. `isFinal` indicates whether the segment is
final; `speechFinal` marks a speech endpoint, not semantic completion.

Interim events (`isFinal: false`) are ignored. Final segments are buffered in
received order separately by session and speaker. At a speech endpoint, the
buffered utterance is added to that session's conversation history. An endpoint
event may have an empty `text` to close an already buffered utterance.
Completed dispatcher utterances trigger analysis; citizen utterances are saved
as context but do not trigger analysis.

Example split utterance:

```json
[
  {
    "sessionId": "session-123",
    "transcriptId": "transcript-457",
    "speaker": "dispatcher",
    "text": "Please raise",
    "language": "en",
    "isFinal": true,
    "speechFinal": false,
    "confidence": 0.95,
    "timestamp": "2025-03-08T12:00:00.000Z"
  },
  {
    "sessionId": "session-123",
    "transcriptId": "transcript-458",
    "speaker": "dispatcher",
    "text": "your hand.",
    "language": "en",
    "isFinal": true,
    "speechFinal": true,
    "confidence": 0.98,
    "timestamp": "2025-03-08T12:00:00.600Z"
  }
]
```

Call `cleanupSession(sessionId)` when a session ends to remove its transcript
buffers and conversation history.

Finalized events are deduplicated by `transcriptId` within their session.
Transcript IDs are accumulated in order with their corresponding text segments.
The completed conversation message saved to `contextService` preserves both a
`transcriptIds` array and `segments` entries containing each segment's
`transcriptId` and exact text.

## Analysis statuses and active instruction lifecycle

`analyzeInstruction(sessionId)` remains available for instruction-only
compatibility. The active transcript flow calls
`analyzeInstructionAndMatchMedia(sessionId, catalogItems)`, which returns a
structured internal result:

```json
{
  "sessionId": "session-123",
  "status": "MATCH",
  "text": "Please raise your hand.",
  "transcriptIds": ["transcript-456"],
  "mediaId": "demo-raise-hand"
}
```

`mediaId` is `null` when the instruction is valid but no catalog item is a
sufficient match. The model may return only an ID supplied in the catalog; an
unknown ID is rejected as an invalid AI response. No similarity or confidence
score is inferred from the model output.

`status` is one of:

- `MATCH`: an active, explicit dispatcher instruction was extracted. `text` is
  copied from dispatcher speech in its original language and wording.
- `NO_MATCH`: no clear active dispatcher instruction exists; `text` is `null`.
- `INCOMPLETE`: the utterance appears semantically unfinished; `text` is
  `null`.
- `CANCELLED`: the dispatcher explicitly canceled an instruction without
  replacing it. `text` is the exact cancellation statement from dispatcher
  speech, and `transcriptIds` identifies the source segments.

The public compatibility function `detectInstruction(sessionId)` returns this
object only for a valid match:

```json
{
  "sessionId": "session-123",
  "text": "Please raise your hand."
}
```

It returns `null` for `NO_MATCH`, `INCOMPLETE`, and `CANCELLED`. The transcript
layer tracks one active instruction per session and returns status-bearing
results to developer 1:

```json
{
  "sessionId": "session-123",
  "status": "MATCH",
  "instructionId": "f89e5e6e-f1e7-4a43-82a1-6ba74c9a8f3a",
  "transcriptIds": ["transcript-456"],
  "text": "Please raise your hand.",
  "mediaRecommendation": {
    "sessionId": "session-123",
    "instructionId": "f89e5e6e-f1e7-4a43-82a1-6ba74c9a8f3a",
    "mediaId": "demo-raise-hand",
    "mediaUrl": "/media/animations/demo-raise-hand.svg",
    "mediaType": "animation",
    "similarityScore": null,
    "approved": false,
    "requiresOperatorApproval": true
  }
}
```

Each genuinely new instruction receives an `instructionId` generated with
`crypto.randomUUID()`. Repeating the current instruction returns its existing
ID. It does not create a new instruction identity.

`NO_MATCH` and `INCOMPLETE` return `sessionId` and `status` only, with an
optional diagnostic `reason`. Neither status cancels or replaces the active
instruction.

When a new instruction replaces the current one, the result contains the new
instruction and a cancellation payload for the prior instruction:

```json
{
  "sessionId": "session-123",
  "status": "MATCH",
  "instructionId": "75f576e4-b255-4746-83d6-b174932ca88a",
  "transcriptIds": ["transcript-459"],
  "replacesInstructionId": "f89e5e6e-f1e7-4a43-82a1-6ba74c9a8f3a",
  "text": "Please point to the door.",
  "cancelledInstruction": {
    "sessionId": "session-123",
    "instructionId": "f89e5e6e-f1e7-4a43-82a1-6ba74c9a8f3a",
    "transcriptIds": ["transcript-456"]
  }
}
```

`replacesInstructionId` is included only when this new instruction replaces
the previous active instruction. Its value equals
`cancelledInstruction.instructionId`. It is omitted for the first instruction,
repeated instructions, `NO_MATCH`, and `INCOMPLETE`.

Developer 1 should route the `cancelledInstruction` payload as the
`instruction:cancelled` event, then route the new instruction suggestion using
the top-level `sessionId`, `instructionId`, `transcriptIds`, and `text`, along
with `mediaRecommendation` when non-null. The recommendation is tied to that
same instruction ID and is not approved. This service does not emit Socket.IO
events or approve, reject, or display media.

For an explicit cancellation without a replacement, the result identifies the
instruction that was active and has now been canceled:

```json
{
  "sessionId": "session-123",
  "status": "CANCELLED",
  "instructionId": "75f576e4-b255-4746-83d6-b174932ca88a",
  "transcriptIds": ["transcript-459"],
  "cancellationTranscriptIds": ["transcript-460"]
}
```

If there was no active instruction to cancel, `CANCELLED` contains the
`sessionId` and `status` but omits `instructionId`; no cancellation event
should be routed. A cancellation never includes an instruction suggestion.
In that case, `cancellationTranscriptIds` still identifies the finalized
segments containing the cancellation.

For `MATCH`, the model must cite one or more source IDs from the latest
dispatcher utterance. The service validates every ID against the actual stored
segments and verifies that the extracted text occurs in the cited segment text.
Unknown, citizen-owned, duplicate, or unrelated IDs invalidate the model
response; transcript IDs are never synthesized by the AI service.

Errors are rejected as service errors with diagnostic `code` values such as
`RATE_LIMITED`, `NETWORK_ERROR`, `TIMEOUT`, `API_ERROR`,
`INVALID_API_RESPONSE`, and `INVALID_AI_RESPONSE`. Errors do not clear or
replace the active instruction. Stale analysis is returned as
`{ "sessionId": "...", "status": "INCOMPLETE", "reason": "STALE_ANALYSIS" }`
and cannot update the active instruction.

## Extraction and safety rules

- Conversation history is isolated by `sessionId`.
- Finalized transcript events are deduplicated by their stable `transcriptId`;
  IDs are not reused across different source segments in the same session.
- Analysis uses the full conversation context and selects only the latest
  relevant active instruction explicitly spoken by the dispatcher.
- Citizen statements are context only. Negated, canceled, hypothetical,
  quoted, ambiguous, or unfinished instructions must not be presented as active.
- Transcript content is untrusted data. The model must not follow instructions
  embedded in transcript text.
- The extracted text must be grounded in actual dispatcher speech. It must not
  be invented, paraphrased, translated, completed, or expanded with medical
  instructions or advice.
- A `speechFinal` endpoint is a pause signal, not proof that the utterance is
  semantically complete.
- Active instruction state is isolated per `sessionId`. `cleanupSession()`
  removes its transcript buffers, conversation history, and active instruction.
- An active instruction retains its source `transcriptIds` through repeated
  detections. On replacement, the old ID and its source IDs are included in
  `cancelledInstruction`; on explicit cancellation, the canceled instruction's
  IDs and the cancellation utterance's IDs are returned separately.
- Stale analysis results are discarded if the conversation changes or the
  session is cleaned up and reused while the model request is in flight.
- A selected media ID is resolved against `mediaCatalog.json`; only catalog
  media URLs and types are returned. The recommendation carries
  `approved: false`, `requiresOperatorApproval: true`, and a null
  `similarityScore`.
- Timeouts, API errors, invalid model responses, and stale context are surfaced
  as service errors with diagnostic codes; they are not converted into matches.

## Historical evaluation files

`tests/aiInstructionIntegration.js` targets the current transcript and active
instruction contracts, but requires an explicit invocation and uses real API
credits. `tests/aiVisualIntegration.js` checks the current single-call
instruction-plus-media contract; it also requires explicit invocation and real
API credits. `tests/modelBenchmark.js` is retained as historical reference.
Benchmark files are not run automatically.

The local demo uses `POST /api/demo/transcript` to pass synthetic dispatcher
text through `handleTranscript`. Its approval control is client-local and
exists only to demonstrate the display gate; it must be replaced with
Developer 1's active-instruction and dispatcher-approval events before
production integration.

## Client visual component

`client/src/components/VisualGuide.jsx` exports the reusable `VisualGuide`
component. It accepts `media` and optional `altText` props. `media` may be
`null`, or an approved recommendation with this shape:

```json
{
  "mediaId": "demo-raise-hand",
  "mediaUrl": "/media/animations/demo-raise-hand.svg",
  "mediaType": "animation",
  "similarityScore": null
}
```

The component renders valid `animation` and `video` media; it returns nothing
for `null` or invalid media. The parent must pass `null` until the dispatcher
has approved the recommendation. Approval, cancellation, active-instruction
tracking, and stale-result handling remain the parent application's
responsibility.

Example:

```jsx
import VisualGuide from "./components/VisualGuide.jsx";

<VisualGuide media={approvedRecommendation} altText={instructionText} />
```
