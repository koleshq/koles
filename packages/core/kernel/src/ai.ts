/**
 * AI layer v0 ([[ai-layer]], ADR 0016 §4). AI works through the same interface as a person: tools are the commands of
 * the enabled modules the caller may run, context is what the caller may read, and nothing is written without the
 * person's confirmation — a plan is shown, applied as one command transaction (`source=ai`), and undone as one.
 *
 *   ai/context.ts    context service: search + focus + who/where, in the caller's rights, within a token budget
 *   ai/providers.ts  AiProvider: AnthropicProvider (with a key), none (without: AI is off), FakeProvider (tests)
 *   ai/plan.ts       tools, plan → apply → (Kernel.undo), inline suggest
 *   ai/parse.ts      deterministic text parsing of the fake provider (lines, date words, rephrase, sentences, words)
 *
 * AI v1 (ADR 0018 §4, ADR 0011): the context is built for its VIEWERS — personal = the caller, shared = everyone who will
 * read the result, and then only what every one of them may read.
 *   ai/ask.ts        POST /v1/ai/ask — an answer with citations, checked by the server; “not found” without any
 *   ai/catchup.ts    POST /v1/ai/catchup — what happened since, 3–6 points, each citing its message
 *   ai/extract.ts    POST /v1/ai/plan { intent: 'extract', sources } — action items of messages → an ordinary plan
 *   ai/transcribe.ts Transcriber (none yet; a fake for tests, Q3) + the transcript stored on the file (core.file.setTranscript)
 */
export { toolsFrom, toolsFor, planFor, applyPlan, suggestFor, summarize, type Plan, type PlanStep, type PlanRequest, type ApplyRequest, type SuggestRequest } from './ai/plan.ts';
export { buildContext, aiLimitsFromEnv, candidateQueries, tokensOf, viewersOf, viewersSql, AI_LIMITS, MAX_VIEWERS, type AiLimits, type ContextRequest } from './ai/context.ts';
export { askFor, postAnswer, aiQuestionOf, localAnswer, checkCitations, typeLabel, QUESTION_MAX, AI_ANSWER_KIND, type Answer, type AskRequest, type Citation, type PostAnswerRequest, type PostedAnswer, type AiAnswerMeta } from './ai/ask.ts';
export { catchupOf, localLine, pickSentence, pointsFor, CATCHUP_LIMIT, type Catchup, type CatchupPointOut, type CatchupRequest } from './ai/catchup.ts';
export { extractPlan, loadSources, cutTitle, MAX_SOURCES } from './ai/extract.ts';
export {
  FakeTranscriber,
  pickTranscriber,
  transcribeFile,
  transcribePending,
  transcribeSweep,
  spacesToTranscribe,
  TRANSCRIBED_ON_UPLOAD,
  TRANSCRIBE_QUEUE,
  SWEEP_AFTER_MS,
  durationOf,
  type Transcriber,
  type TranscribeFile,
  type TranscribeJob,
  type TranscribeRequest,
} from './ai/transcribe.ts';
export {
  pickProvider,
  FakeProvider,
  AnthropicProvider,
  type AiProvider,
  type AiTool,
  type AiContext,
  type AiContextItem,
  type AiIntent,
  type AiPlanRequest,
  type AiPlanResult,
  type AiProposedStep,
  type AiSuggestAction,
  type AiSuggestRequest,
  type AiSuggestResult,
  type AiUsage,
  type AiSource,
  type AiEvidence,
  type AiAskRequest,
  type AiAskResult,
  type AiCatchupPoint,
  type AiCatchupRequest,
  type AiCatchupResult,
} from './ai/providers.ts';
export { extractDate, splitLines, rephrase, parseLine, addDays, sentences, words, bestSentence } from './ai/parse.ts';
