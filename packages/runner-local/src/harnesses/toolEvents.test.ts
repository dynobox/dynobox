import {describe, expect, it} from 'vitest';

import {normalizeToolKind} from './toolEvents.js';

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
