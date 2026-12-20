import type {
  ActionBrief,
  BriefId,
  InstructionBrief,
  TriggerBrief,
} from "@elem-app/arc/runtime";

/** An instruction's checks become eligible together once Arc accepts application. */
export function eligibleWork(brief: ActionBrief | TriggerBrief) {
  const owners = new Map<BriefId, InstructionBrief>();
  if ("instructions" in brief) {
    for (const instruction of brief.instructions) {
      const checks = instruction.postcheck;
      if (!checks) continue;
      for (const id of checks.judgmentIds) owners.set(id, instruction);
      for (const id of checks.observationIds) owners.set(id, instruction);
      for (const id of checks.hostCallIds) owners.set(id, instruction);
    }
  }
  if (!owners.size) {
    const { judgments, observations, hostCalls } = brief;
    return { owners, judgments, observations, hostCalls };
  }
  const eligible = ({ id }: { id: BriefId }) =>
    owners.get(id)?.phase !== "apply";
  return {
    owners,
    judgments: brief.judgments.filter(eligible),
    observations: brief.observations.filter(eligible),
    hostCalls: brief.hostCalls.filter(eligible),
  };
}
