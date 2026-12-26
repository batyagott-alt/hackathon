# Dispatcher intent comparison

The 16 synthetic cases in [intentComparison.js](../tests/intentComparison.js) ran against the configured DeepSeek model with prototype demonstrations enabled. Each version used the same completed transcript inputs and its own handler, model request, validation and catalog resolution. The order alternated. Each case used a fresh session. Correctness required both the expected instruction status and the expected media ID or absence of media. Times include provider latency and local resolution, excluding speech recognition, transcript aggregation, sockets and rendering.

| Case | Original ms | Intent ms | Completed outcome |
| --- | ---: | ---: | --- |
| AED lookup, misspelled | 3746 | 838 | Both correct |
| Open door, Hebrew | 1019 | 1249 | Both correct |
| CPR abbreviation | 1695 | 905 | Original missed the visual, candidate correct |
| Handwashing paraphrase | 2038 | 683 | Both correct |
| Signal ambulance, Hebrew | 2903 | 975 | Both correct |
| Share location paraphrase | 1701 | 740 | Both correct |
| Gloves, misspelled | 921 | 778 | Both correct |
| Bring AED, Hebrew pronoun and prior citizen context | 1408 | 991 | Both correct |
| Clear space paraphrase | 1059 | 896 | Both correct |
| Question | 781 | 646 | Both correct |
| Hebrew negation | 1176 | 1304 | Both correct |
| Hypothetical | 800 | 571 | Both correct |
| Unrelated report | 697 | 1526 | Both correct after candidate cooldown |
| Ambiguous reference | 1438 | 669 | Both correct |
| English negation | 1563 | 1950 | Both correct |
| Unsupported directive | 1342 | 6656 | Both correct |

- Correct supported selections were 8/9 and 9/9. Both withheld all seven unsupported or non-actionable visuals. There were no incorrect visual IDs.
- One candidate request for the unrelated report returned HTTP 429 in 286 ms. The benchmark stopped and resumed that case after cooldown. No runtime retry was added. Counting the initial failure, first-attempt correctness was 15/16 for each version. The completed comparison was 15/16 and 16/16.
- Completed median latency was 1,375 ms and 900.5 ms, respectively. Mean latency was 1,518 ms and 1,336 ms. The slowest candidate request took 6,656 ms versus 3,746 ms originally.
- This is a small comparison with variable provider latency. It cannot establish a production accuracy rate or clinical suitability. The local mapping test covers all 28 IDs separately from model performance.

For an opt-in rerun, extract the preserved project archive and pass its server directory as the baseline argument from the current server directory. This uses the configured provider and consumes API requests.

```sh
node --env-file=.env tests/intentComparison.js <extracted-project>/server
```
