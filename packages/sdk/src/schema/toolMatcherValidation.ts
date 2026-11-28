import {z} from 'zod';

import type {FileToolKind} from '../types/brands.js';

/** File-oriented tool kinds that may carry a path matcher. */
export const FILE_TOOL_KINDS = new Set<FileToolKind>([
  'read_file',
  'write_file',
  'edit_file',
  'search_files',
]);

/** The recorded outcome that a `web_fetch` tool assertion can require. */
export const toolStatusMatcherSchema = z.enum(['success', 'failure']);

export type ToolMatcherValidationMessages = {
  shellMatcherOnlyOnShell: string;
  pathMatcherOnlyOnFileTools: string;
  urlMatcherOnlyOnWebFetch: string;
  statusMatcherOnlyOnWebFetch: string;
  notBoth: string;
};

/** Zod error when a shell command matcher object has the wrong shape. */
export const SHELL_COMMAND_MATCHER_SHAPE_MESSAGE =
  'Shell command matcher must specify exactly one string field: equals, includes, startsWith, or matches.';

/** Semantic validation errors for tool assertion shell/path/url/status matcher placement. */
export const TOOL_MATCHER_MESSAGES: ToolMatcherValidationMessages = {
  shellMatcherOnlyOnShell:
    'Shell command matchers are only supported on shell tool assertions.',
  pathMatcherOnlyOnFileTools:
    'Path matchers are only supported on file-oriented tool assertions.',
  urlMatcherOnlyOnWebFetch:
    'URL matchers are only supported on web_fetch tool assertions.',
  statusMatcherOnlyOnWebFetch:
    'Status matchers are only supported on web_fetch tool assertions.',
  notBoth:
    'Tool assertions may specify a shell command matcher or a path matcher, not both.',
};

const TOOL_ASSERTION_KINDS = ['tool.called', 'tool.notCalled'] as const;

export function isToolAssertionKind(kind: string): boolean {
  return (TOOL_ASSERTION_KINDS as readonly string[]).includes(kind);
}

export function addToolMatcherIssues(
  ctx: z.RefinementCtx,
  path: (string | number)[],
  fields: {
    toolKind: string;
    shellMatcher?: unknown;
    pathMatcher?: unknown;
    urlMatcher?: unknown;
    statusMatcher?: unknown;
  },
  fieldNames: {
    shellMatcherField: string;
    pathMatcherField: string;
  },
  messages: ToolMatcherValidationMessages,
): void {
  const {toolKind, shellMatcher, pathMatcher, urlMatcher, statusMatcher} =
    fields;
  const {shellMatcherField, pathMatcherField} = fieldNames;

  if (shellMatcher !== undefined && toolKind !== 'shell') {
    ctx.addIssue({
      code: 'custom',
      path: [...path, shellMatcherField],
      message: messages.shellMatcherOnlyOnShell,
    });
  }

  if (
    pathMatcher !== undefined &&
    !FILE_TOOL_KINDS.has(toolKind as FileToolKind)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: [...path, pathMatcherField],
      message: messages.pathMatcherOnlyOnFileTools,
    });
  }

  if (urlMatcher !== undefined && toolKind !== 'web_fetch') {
    ctx.addIssue({
      code: 'custom',
      path: [...path, 'url'],
      message: messages.urlMatcherOnlyOnWebFetch,
    });
  }

  if (statusMatcher !== undefined && toolKind !== 'web_fetch') {
    ctx.addIssue({
      code: 'custom',
      path: [...path, 'status'],
      message: messages.statusMatcherOnlyOnWebFetch,
    });
  }

  if (shellMatcher !== undefined && pathMatcher !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: [...path, pathMatcherField],
      message: messages.notBoth,
    });
  }
}

export function validateToolAssertionNode(
  assertion: unknown,
  ctx: z.RefinementCtx,
  path: (string | number)[],
  options: {
    kindField: 'type' | 'kind';
    toolKindField: string;
    shellMatcherField: string;
    pathMatcherField: string;
    messages: ToolMatcherValidationMessages;
  },
): void {
  if (typeof assertion !== 'object' || assertion === null) {
    return;
  }

  const record = assertion as Record<string, unknown>;
  const kind = record[options.kindField];
  if (typeof kind !== 'string' || !isToolAssertionKind(kind)) {
    return;
  }

  addToolMatcherIssues(
    ctx,
    path,
    {
      toolKind: String(record[options.toolKindField] ?? ''),
      shellMatcher: record[options.shellMatcherField],
      pathMatcher: record[options.pathMatcherField],
      urlMatcher: record.url,
      statusMatcher: record.status,
    },
    {
      shellMatcherField: options.shellMatcherField,
      pathMatcherField: options.pathMatcherField,
    },
    options.messages,
  );
}
