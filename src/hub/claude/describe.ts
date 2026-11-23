import type { StepKind } from '../../shared/types';
import { clip, fileName, firstLine, hostName, str } from '../text';

export interface ToolDescription {
  kind: StepKind;
  /** Short sentence for the step list, such as "Edit server.ts". */
  label: string;
  /** The exact thing being run or touched (command line, file path, URL), when there is one. */
  detail?: string;
}

const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const TASK_TOOLS = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'TaskStop']);

/** True for tools that run a shell command. Their command and output feed the Terminal box. */
export function isShellTool(toolName: string): boolean {
  return SHELL_TOOLS.has(toolName);
}

/**
 * Turns a Claude Code tool call into a short human-readable step.
 *
 * @param toolName tool name as reported by the hook, such as `Bash` or `mcp__github__create_issue`
 * @param input the tool's input object. Treated as untrusted: any shape is accepted.
 */
export function describeTool(toolName: string, input: unknown): ToolDescription {
  if (SHELL_TOOLS.has(toolName)) {
    const command = str(input, 'command') ?? '';
    const description = str(input, 'description');
    return {
      kind: 'terminal',
      label: description ? clip(description, 80) : `Run ${firstLine(command, 70)}`,
      detail: command,
    };
  }

  if (EDIT_TOOLS.has(toolName)) {
    const file = str(input, 'file_path') ?? str(input, 'notebook_path') ?? '';
    const verb = toolName === 'Write' ? 'Write' : 'Edit';
    return { kind: 'edit', label: `${verb} ${fileName(file) || 'file'}`, detail: file };
  }

  if (toolName === 'Read') {
    const file = str(input, 'file_path') ?? '';
    return { kind: 'read', label: `Read ${fileName(file) || 'file'}`, detail: file };
  }

  if (toolName === 'Grep' || toolName === 'Glob') {
    const pattern = str(input, 'pattern') ?? '';
    return { kind: 'search', label: `Search ${clip(pattern, 60)}`, detail: pattern };
  }

  if (toolName === 'WebFetch') {
    const url = str(input, 'url') ?? '';
    return { kind: 'web', label: `Fetch ${hostName(url)}`, detail: url };
  }

  if (toolName === 'WebSearch') {
    const query = str(input, 'query') ?? '';
    return { kind: 'web', label: `Search the web: ${clip(query, 60)}`, detail: query };
  }

  if (toolName === 'Agent' || toolName === 'Task') {
    const description = str(input, 'description') ?? str(input, 'subagent_type') ?? 'subagent';
    return { kind: 'agent', label: `Subagent: ${clip(description, 60)}` };
  }

  if (toolName === 'AskUserQuestion') {
    return { kind: 'question', label: 'Ask a question' };
  }

  if (TASK_TOOLS.has(toolName)) {
    return { kind: 'task', label: 'Update the task list' };
  }

  if (toolName === 'Skill') {
    return { kind: 'other', label: `Skill: ${clip(str(input, 'skill') ?? 'skill', 50)}` };
  }

  if (toolName === 'ExitPlanMode') {
    return { kind: 'other', label: 'Present the plan' };
  }

  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (mcp) {
    const server = (mcp[1] ?? '').replace(/^claude_ai_/, '').replace(/[_-]+/g, ' ');
    const tool = (mcp[2] ?? '').replace(/[_-]+/g, ' ');
    return { kind: 'mcp', label: clip(`${server}: ${tool}`, 80) };
  }

  return { kind: 'other', label: clip(toolName, 60) };
}

/**
 * One-line description of a permission request, such as `Bash: npm run build`.
 * Shown in the widget so the user can see what the agent is waiting to do.
 */
export function describePermission(toolName: string, input: unknown): string {
  const { label, detail } = describeTool(toolName, input);
  const mcp = /^mcp__/.test(toolName);
  const name = mcp ? 'MCP' : toolName;
  return clip(`${name}: ${detail && detail.length > 0 ? detail : label}`, 240);
}

/** Longest detail kept for a permission prompt. A longer request has no detail, so a phone cannot allow it. */
export const MAX_DETAIL_CHARS = 6000;
/** A command up to this long, on one line with single spaces, is shown whole by its summary. */
const SHORT_COMMAND_CHARS = 100;

/**
 * The whole of a request whose one-line summary cannot show it: the old and new text of an
 * edit, the content of a file to be written, a command longer than the summary. Shown in full
 * on screens, so a phone can approve an edit it has seen completely.
 *
 * @returns the text, or undefined when the summary already shows everything or the request is
 *   longer than MAX_DETAIL_CHARS (then it is decided where the full request can be read)
 */
export function describeDetail(toolName: string, input: unknown): string | undefined {
  let text: string | undefined;
  if (SHELL_TOOLS.has(toolName)) {
    const command = str(input, 'command') ?? '';
    // Only a short command whose spacing the one-line summary shows as it is needs no detail.
    // The summary collapses whitespace (a lone carriage return separates statements in
    // PowerShell), and a narrow screen may not show 240 characters on its lines.
    if (command.length <= SHORT_COMMAND_CHARS && command === command.replace(/\s+/g, ' ').trim()) return undefined;
    text = command;
  } else if (toolName === 'Edit') {
    const file = str(input, 'file_path') ?? '';
    const all = (input as { replace_all?: unknown } | null)?.replace_all === true;
    text = `File: ${file}\n\nReplace${all ? ' (every occurrence)' : ''}:\n${str(input, 'old_string') ?? ''}\n\nWith:\n${str(input, 'new_string') ?? ''}`;
  } else if (toolName === 'MultiEdit') {
    const file = str(input, 'file_path') ?? '';
    const edits = (input as { edits?: unknown } | null)?.edits;
    if (!Array.isArray(edits)) return undefined;
    const parts = edits.map((edit, i) => {
      const all = (edit as { replace_all?: unknown } | null)?.replace_all === true;
      return `Change ${i + 1}${all ? ' (every occurrence)' : ''}. Replace:\n${str(edit, 'old_string') ?? ''}\n\nWith:\n${str(edit, 'new_string') ?? ''}`;
    });
    text = `File: ${file}\n\n${parts.join('\n\n')}`;
  } else if (toolName === 'Write') {
    text = `File: ${str(input, 'file_path') ?? ''}\n\n${str(input, 'content') ?? ''}`;
  } else if (toolName === 'NotebookEdit') {
    const mode = str(input, 'edit_mode') ?? 'replace';
    text = `Notebook: ${str(input, 'notebook_path') ?? ''}\nCell: ${str(input, 'cell_id') ?? 'new'} (${mode})\n\n${str(input, 'new_source') ?? ''}`;
  }
  if (text === undefined || text.length > MAX_DETAIL_CHARS) return undefined;
  return text;
}
