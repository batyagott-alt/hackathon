LiveAid — When Words Aren't Enough
Every second matters. But what if words aren't enough?

LiveAid is an AI-assisted emergency communication platform that turns spoken dispatcher instructions into real-time medical visual guidance. It combines a live voice call, streaming transcription, context-aware AI and a curated visual catalog to help citizens understand instructions when words alone are not enough.

ForgeHacks December 2026 | AI for Social Good

Live Demo | Demo Video | Devpost
<!-- Add a screenshot of the dispatcher and citizen interfaces after uploading it to the repository. -->Controlled demonstration only. LiveAid is a hackathon prototype. Its medical illustrations have not been clinically validated, and the system is not approved for real emergency use. It does not replace emergency services or professional judgment.

Why LiveAid?
Every second matters. But receiving an instruction is not the same as understanding how to perform it.

In an emergency, stress, unfamiliar medical terminology and uncertainty can make verbal instructions difficult to follow — even when the dispatcher and citizen speak the same language.

According to the American Heart Association's 2025 fact sheet:
- Approximately 350,000 people experience cardiac arrest outside a hospital each year in the United States.
- Only about 41% of adults experiencing out-of-hospital cardiac arrest receive CPR before emergency medical services arrive.
These statistics underscore the importance of timely assistance and motivate our focus on clearer emergency communication. They do not establish the effectiveness of LiveAid.

LiveAid bridges the gap between hearing and understanding an instruction by transforming spoken dispatcher guidance into synchronized, predefined medical animations and visual resources. The AI interprets the conversation in context and proposes a relevant visual, while the dispatcher retains control over what appears on the citizen's screen.

Rather than generating medical advice, LiveAid supports human-to-human communication. Its medical content and potential benefits require professional review and clinical validation.

Emergency response is our first application — not the limit of our vision.

AI supports communication. Humans remain in control.
Key features
Feature	What it does
Live voice calls	Connects a dispatcher and citizen through a shareable session link and two-way WebRTC audio.
Streaming transcription	Transcribes both participants in English with Deepgram Nova-3.
Context-aware AI	Recognizes instructions, corrections, cancellations and resource lookup requests in the conversation.
Controlled visual selection	Maps recognized intents to predefined medical visual guides, rather than generating media.
Dispatcher approval	Lets the dispatcher preview, approve, replace or stop a visual. Pending proposals are not visible to the citizen.
Synchronized citizen view	Displays approved visual guidance and the latest dispatcher text in a responsive interface.
CPR demonstration	Provides a synchronized demonstration timer and rhythm indicator, with an optional dispatcher-side metronome. It does not measure CPR quality or patient condition.
AED resource lookup	Offers an external Israeli AED registry link when appropriate, subject to approval. It does not calculate the nearest device or verify availability.
Architecture
```mermaid
flowchart TD
    A["Dispatcher"] <-->|"WebRTC voice call"| B["Citizen"]
    A --> C["AudioWorklet / PCM audio"]
    B --> C
    C -->|"Socket.IO"| D["Node.js server"]
    D --> E["Deepgram Nova-3"]
    E --> F["Live transcripts"]
    F --> G["Utterance aggregation and context"]
    G --> H["DeepSeek via Adaption"]
    H --> I["Structured intent and instruction"]
    I --> J["Grounding and safety validation"]
    J --> K["Local intent-to-media mapping"]
    M["Structured visual catalog"] --> K
    K --> L["Catalog eligibility checks"]
    L --> N["Dispatcher preview"]
    N --> O{"Human approval"}
    O -->|"Approved"| P["Citizen receives visual"]
    O -->|"Rejected"| Q["Discard proposal"]
    P --> R["Replace or stop visual"]
```
Socket.IO synchronizes transcription, instruction state and approved media across the two interfaces. Audio is captured separately for the voice call and the speech-to-text stream.
Single-call AI and deterministic media mapping
Our initial architecture used a language model for instruction detection followed by an E5 embedding model for semantic media matching. The current pipeline instead uses one structured DeepSeek request per analysis attempt to interpret the conversation, extract grounded dispatcher instructions and classify them into a closed set of intents.

The server then maps the validated intent to a catalog entry. This eliminates E5 as a second inference step in the active call workflow and prevents the model from supplying arbitrary media IDs or URLs. Changes to conversation context can trigger additional analysis attempts.

Examples of the local mapping:
Recognized intent	Media ID
START_CPR_OR_CHEST_COMPRESSIONS	cpr
ASSESS_BREATHING	check-breathing
CHECK_RESPONSIVENESS	check-response
LOCATE_NEARBY_AED	aed-locator
The AI returns structured data, including a status, source transcript IDs, instruction text, intent and the disposition of an existing visual. The server checks the result before creating a proposal.
Structured visual media catalog
The active catalog contains 28 entries: 26 SVG assets, one looping GIF and one external AED resource. The local visual assets include both animated guides and static reference illustrations.

The catalog uses unique identifiers, semantic descriptions, eligibility rules and approval metadata. All 28 entries require dispatcher approval; the 27 local prototype visuals require explicit prototype mode. A further 15 deferred entries are excluded from active matching.

The catalog is independent of the model. New domains can be supported by extending the catalog and corresponding intent mappings, without retraining the language model.

The AED resource links to Defi, an Israeli external registry. Its accuracy and availability are not guaranteed.
Technology stack
Layer	Technology
Frontend	React, JavaScript / JSX, Vite, CSS
Backend	Node.js, Express
Real-time communication	WebRTC, Socket.IO, Web Audio API, AudioWorklet
Speech-to-text	Deepgram Nova-3, English, 150 ms endpointing
AI	DeepSeek via Adaption, structured JSON Schema responses
Media	SVG, GIF, JSON catalog
Testing	Node.js test runner, ESLint
The documented demo model is deepseek-v4.1-flash-1017, configured through ADAPTION_MODEL. Legacy E5 and translation code remain in the repository but are not used in the active English call pipeline. The former Azure Speech instruction TTS path has been removed.
Evaluation and engineering decisions
Intent-based AI selection
A documented 16-scenario synthetic comparison at commit f67ff8d evaluated direct visual selection versus the newer intent-based mapping.
Metric	Original	Intent-based
Correct completed scenarios	15/16	16/16
Correct on first attempt	15/16	15/16
Supported visuals correctly selected	8/9	9/9
Unsupported visuals correctly withheld	7/7	7/7
Median analysis latency	1,375 ms	900.5 ms
Mean analysis latency	1,518 ms	1,336 ms
Median analysis latency decreased by 34.5% in this comparison. One HTTP 429 response required a later retry; the slowest request increased from 3,746 ms to 6,656 ms. These measurements are from a small synthetic text benchmark, not end-to-end call latency.

An earlier instruction-detection benchmark improved from 32/34 successful scenarios to 38/38 after prompt refinement. That result is historical and does not establish final media-selection accuracy.

See [intent comparison](server/docs/intent-comparison.md) and the [earlier benchmark reports](server/tests/results/).
Speech continuity
We compared three Deepgram endpointing settings with the same four English recordings, using 12 connections and approximately 112 seconds of transmitted audio.
Metric	10 ms	150 ms	300 ms
Word error rate	6.25%	6.25%	6.25%
Final transcript segments	14	13	13
Mean time to final transcription	471 ms	650 ms	768 ms
Mean time to analysis handoff	779 ms	952 ms	1,075 ms
We chose 150 ms to balance continuity and responsiveness. Handoff timings exclude AI inference. The experiment revealed that negations could still be split across separate transcript segments, motivating a targeted safeguard rather than simply increasing the general aggregation delay.

See [experiment details](server/docs/englishDemo.md).
Regression coverage
A previously reported focused run recorded 219 passing tests and zero failures in selected suites covering speech continuity, audio transport, instruction analysis, negation, approval and AI recovery. A client production build also passed in earlier verification.

These historical results are not a claim that the entire suite passes at the latest integration commit 14c5753. Legacy E5 tests have had separately reported failures. No final end-to-end performance benchmark is claimed for this version.
Getting started
Prerequisites
- Node.js 24 recommended, with npm.
- A modern browser with microphone access.
- Deepgram and Adaption API credentials and access to the configured model.
1. Install dependencies
From the repository root:
npm --prefix server ci
npm --prefix client ci
2. Configure the server
For a new installation, copy server/.env.example to server/.env. Do not overwrite an existing environment file. Set your own API credentials and add the following values:
DEEPGRAM_API_KEY=<your-deepgram-api-key>
ADAPTION_API_KEY=<your-adaption-api-key>
ADAPTION_MODEL=deepseek-v4.1-flash-1017
ADAPTION_TIMEOUT_MS=15000

CLIENT_URL=http://localhost:5173
PORT=3000

VISUAL_PROTOTYPE_DEMO_MODE=true
VISUAL_DEMO_MODE=false
Important: explicitly enable VISUAL_PROTOTYPE_DEMO_MODE for a controlled demonstration. Without it, the AI may detect instructions while prototype visual proposals remain unavailable. Keep VISUAL_DEMO_MODE=false to retain operator approval mode.

The current code enforces English transcription and 150 ms endpointing. Azure credentials are not required for the active call workflow.

If needed, create client/.env.local:
VITE_SERVER_URL=http://localhost:3000
Never commit credentials or place server-side secrets in VITE_* variables, which are exposed to the browser.
3. Run locally
Open two terminals at the repository root.

Server
npm --prefix server start
Client
npm --prefix client run dev
Service	Local URL
Client	http://localhost:5173
Server health check	http://localhost:3000/api/health
4. Try the controlled demo
1. Open the client and create a call.
2. Copy the citizen invitation link and open it in a second browser window or a separate device on an appropriately configured deployment.
3. Allow microphone access on both sides and converse in English.
4. Use a fictional demonstration scenario to request a supported visual guide.
5. Review the proposal on the dispatcher screen and approve it to display the visual on the citizen screen.
6. Try replacing or stopping the visual, then end the call.
Use demonstration data only. Do not enter real patient information.

For testing from different networks, configure HTTPS, allowed client origins, WebSocket support and suitable STUN/TURN connectivity. Previous integration testing used Google Cloud; the final deployment URL and end-to-end results are not asserted here.
Testing and repository layout
npm --prefix server test
npm --prefix client test
npm --prefix client run build
npm --prefix client run lint
Some optional provider benchmarks use external services and may consume credits.
client/
  public/media/animations/    Visual assets
  src/components/            Dispatcher and citizen interfaces
  src/hooks/                 Session and visual state
  src/services/              Audio and real-time communication

server/
  server.js                  Express and Socket.IO entry point
  services/                  Transcription, AI, intent mapping, approval
  socket/                    Real-time event handlers
  data/                      Active and deferred media catalogs
  tests/                     Tests and saved experimental results
  docs/                      Architecture and experiment documentation

docs/                        Integration documentation
Technical references:
- [AI integration and response contract](server/docs/aiIntegration.md)
- [Visual instruction coordinator](server/docs/visualInstructionCoordinator.md)
- [Targeted negation](server/docs/targetedNegation.md)
- [Active media catalog](server/data/mediaCatalog.json)
Safety, privacy and limitations
- Human oversight: all active visual entries require dispatcher approval.
- Grounding: instruction text and transcript IDs are validated against actual dispatcher speech. Unknown intents and ineligible media are rejected.
- Negation and cancellation: targeted handling of corrections, split negations and unresolved instructions protects against inappropriate approval. Ambiguous cases may require clarification or manual cancellation.
- Stale-result protection: session context revisions and instruction IDs help prevent outdated responses and approvals. Pending proposals and displayed visuals are tracked separately.
- Recovery: provider errors are surfaced to the dispatcher; validated recovery can clear the corresponding AI error.
- Privacy: audio is sent to Deepgram, and relevant conversation context is sent to the AI provider. Session state is stored in server memory. Treat invitation links as sensitive.
- Scope: the current prototype supports English-only communication. It does not provide real-time translation or synthesized instruction speech, clinical diagnosis, CPR performance measurement or verified AED availability.
LiveAid is intended for controlled demonstrations, not actual emergencies. It has not been clinically validated or certified for medical use or compliance with healthcare privacy standards.
Future direction
Our focus is emergency communication. The underlying separation of conversation understanding, intent mapping, media assets and human approval also creates a foundation for remote technical support, accessible instruction and guided training. Future work includes multilingual communication, broader real-world testing, qualified clinical review and stronger privacy and deployment controls.
Team
Built by Batya, Channa, Hadassah and Rachel for ForgeHacks December 2026.
LiveAid — When words aren't enough.
