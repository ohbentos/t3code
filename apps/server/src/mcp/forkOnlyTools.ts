import { WorktreeAddRepositoryTool } from "./toolkits/worktree/addRepository.ts";

/**
 * Tools this fork adds on top of upstream. The context budget test leaves them out, so
 * agentContextBudget.json stays upstream's and merges from upstream never conflict on it.
 */
export const forkOnlyToolNames: ReadonlySet<string> = new Set([WorktreeAddRepositoryTool.name]);
