/** Names of the coding agents for labels in the run log, where the catalogue from /meta is not at hand. */
const TITLES: Record<string, string> = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', grok: 'Grok' };

/** Label for the agent of a log entry. Entries from before agents could be picked have none and were Claude's. */
export function agentLabel(agent: unknown): string {
  if (agent === undefined || agent === null || agent === '') return 'Claude';
  return TITLES[String(agent)] ?? String(agent);
}

/** Block types that run an agent; `claude` is the type of older formulas. */
export function isAgentBlock(type: string | undefined): boolean {
  return type === 'agent' || type === 'claude';
}
