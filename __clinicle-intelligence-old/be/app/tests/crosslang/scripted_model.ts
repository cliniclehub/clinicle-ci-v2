// The scripted model the router parity and route shadow tests answer the router with. test_router_parity.py's `reply`
// is the same function, so both runtimes see the same replies for the same prompts.
export type Policy =
  | { kind: "schedule"; replies: string[] }
  | { kind: "name"; target: string; followUpTo: number | null; fence: boolean };

export function reply(policy: Policy, prompt: string, index: number): string {
  if (policy.kind === "schedule") return policy.replies[index] ?? '{"specialist":0}';
  const { specialists } = JSON.parse(prompt.split("\n").at(-1)!) as { specialists: { name: string }[] };
  const pick = specialists.map(({ name }) => name).indexOf(policy.target) + 1;
  const text = JSON.stringify(policy.followUpTo === null ? { specialist: pick } : { specialist: pick, followUpTo: policy.followUpTo });
  return policy.fence ? `\`\`\`json\n${text}\n\`\`\`` : text;
}
