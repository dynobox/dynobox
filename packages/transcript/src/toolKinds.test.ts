import {describe, expect, it} from 'vitest';

import {normalizeToolKind} from './toolKinds.js';

describe('normalizeToolKind', () => {
  it.each([
    ['Skill', 'skill'],
    ['skill', 'skill'],
    ['edit_file', 'edit_file'],
    ['call_mcp_tool', 'mcp'],
    ['ListMcpResourcesTool', 'mcp'],
    ['ReadMcpResourceTool', 'mcp'],
    ['WaitForMcpServers', 'mcp'],
    ['PowerShell', 'shell'],
    ['exec_command', 'shell'],
    ['view_image', 'read_file'],
    ['Task', 'task'],
    ['Agent', 'task'],
    ['ListAgents', 'task'],
    ['SendMessage', 'task'],
    ['SubagentHandback', 'task'],
    ['TaskStop', 'task'],
    ['Monitor', 'task'],
    ['CronCreate', 'task'],
    ['CronDelete', 'task'],
    ['CronList', 'task'],
    ['ScheduleWakeup', 'task'],
    ['RemoteTrigger', 'task'],
    ['spawn_agent', 'task'],
    ['followup_task', 'task'],
    ['interrupt_agent', 'task'],
    ['list_agents', 'task'],
    ['wait_agent', 'task'],
    ['write_stdin', 'task'],
    ['multi_agent_v1.spawn_agent', 'task'],
    ['multi_agent_v1.send_input', 'task'],
    ['multi_agent_v1.wait_agent', 'task'],
    ['multi_agent_v1.close_agent', 'task'],
    ['multi_agent_v1.resume_agent', 'task'],
    ['NotebookEdit', 'edit_file'],
    ['UnexpectedTool', 'unknown'],
  ])('maps %s to %s', (rawName, kind) => {
    expect(normalizeToolKind(rawName)).toBe(kind);
  });
});

describe('normalizeToolKind per harness', () => {
  it('normalizes representative Claude Code raw tool names', () => {
    expect(normalizeToolKind('Bash')).toBe('shell');
    expect(normalizeToolKind('Read')).toBe('read_file');
    expect(normalizeToolKind('Write')).toBe('write_file');
    expect(normalizeToolKind('Edit')).toBe('edit_file');
    expect(normalizeToolKind('MultiEdit')).toBe('edit_file');
    expect(normalizeToolKind('Glob')).toBe('search_files');
    expect(normalizeToolKind('Grep')).toBe('search_files');
    expect(normalizeToolKind('WebFetch')).toBe('web_fetch');
    expect(normalizeToolKind('WebSearch')).toBe('web_search');
    expect(normalizeToolKind('Task')).toBe('task');
    expect(normalizeToolKind('mcp__github__search')).toBe('mcp');
    expect(normalizeToolKind('UnexpectedTool')).toBe('unknown');
  });

  it('normalizes representative OpenCode raw tool names', () => {
    expect(normalizeToolKind('bash')).toBe('shell');
    expect(normalizeToolKind('read')).toBe('read_file');
    expect(normalizeToolKind('write')).toBe('write_file');
    expect(normalizeToolKind('edit')).toBe('edit_file');
    expect(normalizeToolKind('apply_patch')).toBe('edit_file');
    expect(normalizeToolKind('patch')).toBe('edit_file');
    expect(normalizeToolKind('shell')).toBe('shell');
    expect(normalizeToolKind('glob')).toBe('search_files');
    expect(normalizeToolKind('grep')).toBe('search_files');
    expect(normalizeToolKind('list')).toBe('search_files');
    expect(normalizeToolKind('find')).toBe('search_files');
    expect(normalizeToolKind('ls')).toBe('search_files');
    expect(normalizeToolKind('search')).toBe('search_files');
    expect(normalizeToolKind('webfetch')).toBe('web_fetch');
    expect(normalizeToolKind('webFetch')).toBe('web_fetch');
    expect(normalizeToolKind('websearch')).toBe('web_search');
    expect(normalizeToolKind('webSearch')).toBe('web_search');
    expect(normalizeToolKind('task')).toBe('task');
    expect(normalizeToolKind('list_mcp_resources')).toBe('mcp');
    expect(normalizeToolKind('list_mcp_resource_templates')).toBe('mcp');
    expect(normalizeToolKind('read_mcp_resource')).toBe('mcp');
  });

  it('normalizes representative Antigravity raw tool names', () => {
    expect(normalizeToolKind('run_command')).toBe('shell');
    expect(normalizeToolKind('view_file')).toBe('read_file');
    expect(normalizeToolKind('write_to_file')).toBe('write_file');
    expect(normalizeToolKind('replace_file_content')).toBe('edit_file');
    expect(normalizeToolKind('multi_replace_file_content')).toBe('edit_file');
    expect(normalizeToolKind('list_dir')).toBe('search_files');
    expect(normalizeToolKind('find_by_name')).toBe('search_files');
    expect(normalizeToolKind('grep_search')).toBe('search_files');
    expect(normalizeToolKind('code_search')).toBe('search_files');
    expect(normalizeToolKind('search_web')).toBe('web_search');
    expect(normalizeToolKind('read_url_content')).toBe('web_fetch');
    expect(normalizeToolKind('invoke_subagent')).toBe('task');
    expect(normalizeToolKind('manage_task')).toBe('task');
    expect(normalizeToolKind('manage_subagents')).toBe('task');
    expect(normalizeToolKind('mcp_github_search')).toBe('mcp');
  });
});
