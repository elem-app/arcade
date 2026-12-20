import type { EvalCaseMetadata } from "./types.js";

function definition(
  id: string,
  title: string,
  smoke = false,
): EvalCaseMetadata {
  return {
    id,
    title,
    profile: smoke ? "smoke" : "extended",
  };
}

export const CASES = {
  batchConcurrentWorkers: definition(
    "batch-concurrent-workers",
    "collects two private answers concurrently before confirming completion",
  ),
  batchConsolidatedInstructions: definition(
    "batch-consolidated-instructions",
    "fulfills both consolidated instructions for distinct audiences",
  ),
  batchIndependentLoop: definition(
    "batch-independent-loop",
    "repeats only the approval request while retaining the receipt and quantity",
  ),
  commandActionResult: definition(
    "command-action-result",
    "uses a worker command result in an action",
    true,
  ),
  commandBetweenRoutines: definition(
    "command-between-routines",
    "shares command artifacts while preserving provider context isolation",
  ),
  commandWaitsForRoutine: definition(
    "command-waits-for-routine",
    "orders a command after an audience-blocked routine and before its successor",
  ),
  commandTriggerResult: definition(
    "command-trigger-result",
    "activates only when a trigger command permits it",
  ),
  standingGuidanceInstruction: definition(
    "standing-guidance-instruction",
    "uses standing guidance to format and address an instruction reply",
  ),
  standingGuidanceObservation: definition(
    "standing-guidance-observation",
    "uses standing guidance to select the observed record",
  ),
  standingGuidanceTrigger: definition(
    "standing-guidance-trigger",
    "resolves trigger questions independently of conflicting action guidance",
  ),
  sdkSessionContinuity: definition(
    "sdk-session-continuity",
    "preserves SDK session continuity and workspace cwd",
    true,
  ),
  contextVisibilityRole: definition(
    "context-visibility-role",
    "shares provider-private context between same-role nodes",
  ),
  contextVisibilityNode: definition(
    "context-visibility-node",
    "isolates provider-private context between node-owned sessions",
  ),
  replyToUser: definition("reply-to-user", "replies to the originator"),
  showUser: definition("show-user", "shows content to the originator"),
  notifySupervisor: definition(
    "notify-supervisor",
    "notifies a named supervisor audience",
  ),
  replyFromUserRequest: definition(
    "reply-from-user-request",
    "preserves inbound-only reply content",
    true,
  ),
  sendQuestionWithoutWaiting: definition(
    "send-question-without-waiting",
    "sends question-shaped content without waiting",
    true,
  ),
  replyWithoutParticipant: definition(
    "reply-without-participant",
    "keeps an unaudienced reply private",
  ),
  showWithoutParticipant: definition(
    "show-without-participant",
    "keeps unaudienced shown content private",
  ),
  notifyWithoutParticipant: definition(
    "notify-without-participant",
    "keeps an unaudienced notification private",
  ),
  analyzeUserWithoutCommunication: definition(
    "analyze-user-without-communication",
    "does not infer communication from analysis",
  ),
  audienceQuestion: definition(
    "audience-question",
    "asks the originator and a named audience",
    true,
  ),
  freeformQuestion: definition(
    "freeform-question",
    "waits for a freeform originator answer",
    true,
  ),
  promptlessDiscussion: definition(
    "promptless-discussion",
    "pauses for feedback established by prior outbound context",
    true,
  ),
  sdkPauseResume: definition(
    "sdk-pause-resume",
    "pauses and resumes the same SDK routine",
  ),
  userRequestFidelity: definition(
    "user-request-fidelity",
    "preserves realistic inbound-only request facts",
    true,
  ),
  distributedInformation: definition(
    "distributed-information",
    "combines inbound and Arc-authored facts",
  ),
  groupedObservation: definition(
    "grouped-observation",
    "commits grouped observation values",
  ),
  arrayObservation: definition(
    "array-observation",
    "commits ordered array observation values",
  ),
  structObservation: definition(
    "struct-observation",
    "commits a nested Struct observation and branches on its fields",
  ),
  structArrayObservation: definition(
    "struct-array-observation",
    "commits ordered Struct-array observations with nested records",
  ),
  structTriggerObservation: definition(
    "struct-trigger-observation",
    "selects a trigger from a nested Struct and persists its complete value",
  ),
  structArrayTriggerObservation: definition(
    "struct-array-trigger-observation",
    "selects a trigger from an ordered Struct array and persists its complete value",
  ),
  groupedObserveOrAsk: definition(
    "grouped-observe-or-ask",
    "commits observed and asked values together",
    true,
  ),
  participantObserveOrAsk: definition(
    "participant-observe-or-ask",
    "asks a named participant for a missing numeric observation",
  ),
  groupedParticipantObserveOrAsk: definition(
    "grouped-participant-observe-or-ask",
    "asks distinct participants and commits their answers to the corresponding grouped cells",
  ),
  unionObservation: definition(
    "union-observation",
    "extracts overlapping numeric alternatives and an explicit no-preference answer",
  ),
  unionContainerObservation: definition(
    "union-container-observation",
    "commits union values inside structs and ordered arrays",
  ),
  unionUnknownObservation: definition(
    "union-unknown-observation",
    "keeps a missing union answer unset instead of inferring no preference",
  ),
  unionObserveOrAsk: definition(
    "union-observe-or-ask",
    "asks for a missing union answer and commits an explicit no-preference reply",
  ),
  unionTriggerObservation: definition(
    "union-trigger-observation",
    "activates on explicit union answers while missing information stays unknown",
  ),
  unionContainerTriggerObservation: definition(
    "union-container-trigger-observation",
    "selects a trigger from union values in nested containers",
  ),
  claudePreparedInstructionStart: definition(
    "claude-prepared-instruction-start",
    "uses a prepared Claude instruction start",
  ),
  claudeArtifactHandoff: definition(
    "claude-artifact-handoff",
    "passes an artifact between Claude workers",
    true,
  ),
  claudeFilesystemPermission: definition(
    "claude-filesystem-permission",
    "resolves a Claude filesystem permission ask",
  ),
  claudeFastTriggerPool: definition(
    "claude-fast-trigger-pool",
    "uses and replenishes the Claude trigger-stage pool",
    true,
  ),
  openaiFastTriggerResolution: definition(
    "openai-fast-trigger-resolution",
    "resolves a semantic trigger with OpenAI",
    true,
  ),
} as const;

export const COMMUNICATION_CASES = [
  CASES.standingGuidanceInstruction,
  CASES.replyToUser,
  CASES.showUser,
  CASES.notifySupervisor,
  CASES.replyFromUserRequest,
  CASES.sendQuestionWithoutWaiting,
  CASES.replyWithoutParticipant,
  CASES.showWithoutParticipant,
  CASES.notifyWithoutParticipant,
  CASES.analyzeUserWithoutCommunication,
] as const;

export const CONTEXT_CASES = [
  CASES.contextVisibilityRole,
  CASES.contextVisibilityNode,
] as const;

export const BEHAVIORAL_CASES = [
  CASES.userRequestFidelity,
  CASES.distributedInformation,
] as const;

export const OBSERVATION_CASES = [
  CASES.standingGuidanceObservation,
  CASES.groupedObservation,
  CASES.arrayObservation,
  CASES.structObservation,
  CASES.structArrayObservation,
  CASES.groupedObserveOrAsk,
  CASES.participantObserveOrAsk,
  CASES.groupedParticipantObserveOrAsk,
  CASES.unionObservation,
  CASES.unionContainerObservation,
  CASES.unionUnknownObservation,
  CASES.unionObserveOrAsk,
] as const;
