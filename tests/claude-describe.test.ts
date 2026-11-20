import { describe, expect, it } from 'vitest';
import { describePermission, describeTool } from '../src/hub/claude/describe';

describe('describeTool', () => {
  it('prefers the description of a shell command and keeps the command as detail', () => {
    expect(describeTool('Bash', { command: 'npm test', description: 'Run the tests' })).toEqual({ kind: 'terminal', label: 'Run the tests', detail: 'npm test' });
    expect(describeTool('PowerShell', { command: 'Get-ChildItem\nGet-Date' }).label).toBe('Run Get-ChildItem');
  });

  it('names files by their last path segment on Windows and POSIX paths', () => {
    expect(describeTool('Edit', { file_path: 'C:\\repo\\src\\app.ts' }).label).toBe('Edit app.ts');
    expect(describeTool('Write', { file_path: '/repo/README.md' }).label).toBe('Write README.md');
    expect(describeTool('Read', { file_path: '/repo/notes.md' })).toMatchObject({ kind: 'read', label: 'Read notes.md' });
  });

  it('describes searches and web access', () => {
    expect(describeTool('Grep', { pattern: 'TODO' })).toMatchObject({ kind: 'search', label: 'Search TODO' });
    expect(describeTool('WebFetch', { url: 'https://www.example.com/docs/page' }).label).toBe('Fetch example.com');
    expect(describeTool('WebSearch', { query: 'vite config' }).label).toBe('Search the web: vite config');
  });

  it('makes MCP tool names readable', () => {
    expect(describeTool('mcp__claude_ai_Google_Calendar__create_event', {})).toEqual({ kind: 'mcp', label: 'Google Calendar: create event' });
  });

  it('copes with missing or malformed input', () => {
    expect(describeTool('Edit', undefined).label).toBe('Edit file');
    expect(describeTool('Bash', 'not an object').kind).toBe('terminal');
    expect(describeTool('SomeNewTool', null)).toEqual({ kind: 'other', label: 'SomeNewTool' });
  });
});

describe('describePermission', () => {
  it('shows the exact command or file being requested', () => {
    expect(describePermission('Bash', { command: 'git push', description: 'Push' })).toBe('Bash: git push');
    expect(describePermission('Edit', { file_path: 'C:\\repo\\a.ts' })).toBe('Edit: C:\\repo\\a.ts');
  });

  it('falls back to the label when there is nothing more specific', () => {
    expect(describePermission('mcp__github__create_issue', {})).toBe('MCP: github: create issue');
  });
});
