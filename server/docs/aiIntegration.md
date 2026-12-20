# AI Instruction Extraction Integration

## Responsibilities

The AI service analyzes conversation history and extracts the latest active,
explicit instruction spoken by the dispatcher. It does not choose a media item,
load the media catalog, or display media.

Developer 4 is responsible for matching the extracted text to the shared media
catalog with a multilingual embedding model. A media match is only a proposal:
dispatcher approval is required before any media is displayed.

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

`analyzeInstruction(sessionId)` returns a structured internal result:

```json
{
  "sessionId": "session-123",
  "status": "MATCH",
  "text": "Please raise your hand.",
  "transcriptIds": ["transcript-456"]
}
```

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
  "text": "Please raise your hand."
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
the top-level `sessionId`, `instructionId`, `transcriptIds`, and `text`. This
is a contract description only; this service does not emit Socket.IO events.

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
- Timeouts, API errors, invalid model responses, and stale context are surfaced
  as service errors with diagnostic codes; they are not converted into matches.

## Historical evaluation files

`tests/aiInstructionIntegration.js` targets the current transcript and active
instruction contracts, but requires an explicit invocation and uses real API
credits. `tests/modelBenchmark.js` is retained as historical reference; its
expected outputs evaluate the previous architecture, where the model selected
a media ID. It does not measure the current instruction-text extraction
contract. Benchmark files are not run automatically.
