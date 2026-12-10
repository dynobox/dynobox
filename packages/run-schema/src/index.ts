import {z} from 'zod';

export const RUN_UPLOAD_V2_SCHEMA_VERSION = 2 as const;
export const RUN_UPLOAD_V3_SCHEMA_VERSION = 3 as const;
export const RUN_UPLOAD_V4_SCHEMA_VERSION = 4 as const;
export const RUN_UPLOAD_V5_SCHEMA_VERSION = 5 as const;
export const RUN_UPLOAD_V6_SCHEMA_VERSION = 6 as const;
export const RUN_UPLOAD_V7_SCHEMA_VERSION = 7 as const;
export const RUN_UPLOAD_SCHEMA_VERSION = 8 as const;

export const RUN_UPLOAD_STATUS = ['passed', 'failed'] as const;
export const RUN_UPLOAD_JOB_STATUS = [
  'passed',
  'setup_failed',
  'harness_failed',
  'assertion_failed',
] as const;
export const RUN_JOB_ARTIFACT_KINDS = ['raw_transcript'] as const;

export const RUN_ARTIFACT_LIMITS = {
  /** Maximum gzip-compressed bytes accepted per job artifact upload. */
  maxCompressedBytes: 10 * 1024 * 1024,
  /** Default retention period for uploaded job artifacts, in days. */
  retentionDays: 7,
  /** Maximum length of an artifact MIME content type string. */
  contentTypeLength: 128,
} as const;

export const RUN_UPLOAD_LIMITS = {
  cliVersionLength: 64,
  gitHashLength: 128,
  gitBranchLength: 512,
  gitRepositoryLength: 512,
  gitUserNameLength: 256,
  gitUserEmailLength: 320,
  inputPathLength: 256,
  targetLength: 256,
  dynoPathLength: 512,
  dynoNameLength: 256,
  scenarioIdLength: 512,
  scenarioNameLength: 512,
  harnessIdLength: 64,
  modelLength: 128,
  harnessVersionLength: 128,
  assertionIdLength: 512,
  assertionLabelLength: 512,
  assertionTypeLength: 64,
  assertionMessageLength: 2_000,
  diagnosticsPerJob: 20,
  diagnosticLength: 2_000,
  warningsPerJob: 20,
  warningLength: 2_000,
  assertionDetailLength: 2_000,
  assertionChildren: 50,
  evidenceItems: 50,
  dynos: 200,
  jobsPerDyno: 1_000,
  assertionsPerJob: 200,
  mcpNameLength: 128,
  mcpCodeLength: 64,
  mcpFailuresPerJob: 20,
  mcpCallsPerJob: 200,
  conversationTurns: 20,
  httpMethodLength: 16,
  httpHostLength: 253,
  httpPathLength: 2_048,
  httpHostsPerJob: 50,
  httpCallsPerJob: 200,
} as const;

const countSchema = z.number().int().nonnegative();
const durationMsSchema = z.number().int().nonnegative();

const optionalNullableString = (maxLength: number) =>
  z.string().min(1).max(maxLength).nullable().optional();

const assertionDetailString = z
  .string()
  .min(1)
  .max(RUN_UPLOAD_LIMITS.assertionDetailLength);
const assertionMatcherString = z
  .string()
  .min(1)
  .max(RUN_UPLOAD_LIMITS.assertionDetailLength)
  .nullable()
  .optional();
const verifyAssertionMatcherString = z
  .string()
  .max(RUN_UPLOAD_LIMITS.assertionDetailLength)
  .nullable()
  .optional();

const assertionMatcherSchema = z
  .object({
    equals: assertionMatcherString,
    includes: assertionMatcherString,
    startsWith: assertionMatcherString,
    matches: assertionMatcherString,
  })
  .strict();

const verifyAssertionMatcherSchema = z
  .object({
    equals: verifyAssertionMatcherString,
    includes: verifyAssertionMatcherString,
    startsWith: verifyAssertionMatcherString,
    matches: verifyAssertionMatcherString,
  })
  .strict();

const regexPatternSchema = z
  .object({
    source: assertionDetailString,
    flags: z.string().max(16),
  })
  .strict();

const commandMatcherSchema = z
  .object({
    args: z
      .array(assertionDetailString)
      .max(RUN_UPLOAD_LIMITS.assertionChildren)
      .optional(),
    argsInOrder: z
      .array(assertionDetailString)
      .max(RUN_UPLOAD_LIMITS.assertionChildren)
      .optional(),
    argsMatching: z
      .array(regexPatternSchema)
      .max(RUN_UPLOAD_LIMITS.assertionChildren)
      .optional(),
    originalIncludes: assertionDetailString.optional(),
    originalMatches: regexPatternSchema.optional(),
  })
  .strict();

const assertionCommandDetailSchema = z.union([
  assertionMatcherSchema,
  commandMatcherSchema,
  assertionDetailString,
]);

const runUploadAssertionDefinitionNodeV2Schema = z
  .object({
    type: z.string().min(1).max(RUN_UPLOAD_LIMITS.assertionTypeLength),
    tool: optionalNullableString(RUN_UPLOAD_LIMITS.mcpNameLength),
    /** MCP server name for `mcp.called` / `mcp.notCalled` (v5+). */
    server: optionalNullableString(RUN_UPLOAD_LIMITS.mcpNameLength),
    executable: optionalNullableString(RUN_UPLOAD_LIMITS.assertionDetailLength),
    command: assertionCommandDetailSchema.optional(),
    endpointId: optionalNullableString(RUN_UPLOAD_LIMITS.assertionDetailLength),
    status: z.number().int().optional(),
    skill: optionalNullableString(RUN_UPLOAD_LIMITS.assertionDetailLength),
    exitCode: z.number().int().optional(),
    stdout: verifyAssertionMatcherSchema.optional(),
    stderr: verifyAssertionMatcherSchema.optional(),
    path: optionalNullableString(RUN_UPLOAD_LIMITS.assertionDetailLength),
    text: optionalNullableString(RUN_UPLOAD_LIMITS.assertionDetailLength),
  })
  .strict();

export const runUploadAssertionDefinitionV2Schema =
  runUploadAssertionDefinitionNodeV2Schema
    .extend({
      steps: z
        .array(runUploadAssertionDefinitionNodeV2Schema)
        .max(RUN_UPLOAD_LIMITS.assertionChildren)
        .optional(),
    })
    .strict();

export const runUploadAssertionDisplayChildV2Schema = z
  .object({
    index: z.number().int().positive(),
    type: z.string().min(1).max(RUN_UPLOAD_LIMITS.assertionTypeLength),
    title: assertionDetailString,
    expectation: assertionDetailString,
    observed: optionalNullableString(RUN_UPLOAD_LIMITS.assertionDetailLength),
    passed: z.boolean().nullable(),
  })
  .strict();

export const runUploadAssertionDisplayV2Schema = z
  .object({
    title: assertionDetailString,
    expectation: assertionDetailString,
    observed: optionalNullableString(RUN_UPLOAD_LIMITS.assertionDetailLength),
    children: z
      .array(runUploadAssertionDisplayChildV2Schema)
      .max(RUN_UPLOAD_LIMITS.assertionChildren),
  })
  .strict();

export const runUploadAssertionEvidenceV2Schema = z
  .object({
    observedCount: countSchema.optional(),
    matchedCount: countSchema.optional(),
    matchedBranchIndex: z.number().int().positive().optional(),
    observedKinds: z
      .array(z.string().min(1).max(RUN_UPLOAD_LIMITS.assertionTypeLength))
      .max(RUN_UPLOAD_LIMITS.evidenceItems)
      .optional(),
    matches: z
      .array(assertionDetailString)
      .max(RUN_UPLOAD_LIMITS.evidenceItems)
      .optional(),
  })
  .strict();

export const runUploadTotalsV2Schema = z
  .object({
    jobs: countSchema,
    passed: countSchema,
    failed: countSchema,
    warnings: countSchema,
    durationMs: durationMsSchema,
  })
  .strict();

export const runUploadAssertionV2Schema = z
  .object({
    assertionId: z.string().min(1).max(RUN_UPLOAD_LIMITS.assertionIdLength),
    label: z.string().min(1).max(RUN_UPLOAD_LIMITS.assertionLabelLength),
    type: z.string().min(1).max(RUN_UPLOAD_LIMITS.assertionTypeLength),
    passed: z.boolean(),
    message: z.string().min(1).max(RUN_UPLOAD_LIMITS.assertionMessageLength),
    definition: runUploadAssertionDefinitionV2Schema.optional(),
    display: runUploadAssertionDisplayV2Schema.optional(),
    evidence: runUploadAssertionEvidenceV2Schema.optional(),
  })
  .strict();

export const runUploadJobV2Schema = z
  .object({
    jobId: z.string().min(1).max(RUN_UPLOAD_LIMITS.scenarioIdLength),
    scenario: z
      .object({
        id: z.string().min(1).max(RUN_UPLOAD_LIMITS.scenarioIdLength),
        name: z.string().min(1).max(RUN_UPLOAD_LIMITS.scenarioNameLength),
      })
      .strict(),
    harness: z
      .object({
        id: z.string().min(1).max(RUN_UPLOAD_LIMITS.harnessIdLength),
        model: optionalNullableString(RUN_UPLOAD_LIMITS.modelLength),
      })
      .strict(),
    iteration: z.number().int().positive(),
    status: z.enum(RUN_UPLOAD_JOB_STATUS),
    passed: z.boolean(),
    durationMs: durationMsSchema,
    assertions: z
      .array(runUploadAssertionV2Schema)
      .max(RUN_UPLOAD_LIMITS.assertionsPerJob),
    diagnostics: z
      .array(z.string().min(1).max(RUN_UPLOAD_LIMITS.diagnosticLength))
      .max(RUN_UPLOAD_LIMITS.diagnosticsPerJob),
    warnings: z
      .array(z.string().min(1).max(RUN_UPLOAD_LIMITS.warningLength))
      .max(RUN_UPLOAD_LIMITS.warningsPerJob),
  })
  .strict();

export const runUploadJobV3Schema = runUploadJobV2Schema
  .extend({
    harness: z
      .object({
        id: z.string().min(1).max(RUN_UPLOAD_LIMITS.harnessIdLength),
        model: optionalNullableString(RUN_UPLOAD_LIMITS.modelLength),
        version: z
          .string()
          .min(1)
          .max(RUN_UPLOAD_LIMITS.harnessVersionLength)
          .nullable(),
      })
      .strict(),
  })
  .strict();

/**
 * One authored `.dyno` test spec inside a run, grouped under the target it
 * tests. Jobs nest here so per-dyno totals stay self-describing.
 */
export const runUploadDynoV2Schema = z
  .object({
    dynoPath: z.string().min(1).max(RUN_UPLOAD_LIMITS.dynoPathLength),
    name: optionalNullableString(RUN_UPLOAD_LIMITS.dynoNameLength),
    target: z.string().min(1).max(RUN_UPLOAD_LIMITS.targetLength),
    status: z.enum(RUN_UPLOAD_STATUS),
    totals: runUploadTotalsV2Schema,
    jobs: z.array(runUploadJobV2Schema).max(RUN_UPLOAD_LIMITS.jobsPerDyno),
  })
  .strict();

export const runUploadDynoV3Schema = runUploadDynoV2Schema
  .extend({
    jobs: z.array(runUploadJobV3Schema).max(RUN_UPLOAD_LIMITS.jobsPerDyno),
  })
  .strict();

export const RunUploadV2 = z
  .object({
    schemaVersion: z.literal(RUN_UPLOAD_V2_SCHEMA_VERSION),
    createdAt: z.iso.datetime(),
    cliVersion: z.string().min(1).max(RUN_UPLOAD_LIMITS.cliVersionLength),
    gitHash: optionalNullableString(RUN_UPLOAD_LIMITS.gitHashLength),
    /** The path the CLI was pointed at (`dynobox run <inputPath>`). */
    inputPath: optionalNullableString(RUN_UPLOAD_LIMITS.inputPathLength),
    status: z.enum(RUN_UPLOAD_STATUS),
    totals: runUploadTotalsV2Schema,
    dynos: z.array(runUploadDynoV2Schema).max(RUN_UPLOAD_LIMITS.dynos),
  })
  .strict();

export const RunUploadV3 = RunUploadV2.extend({
  schemaVersion: z.literal(RUN_UPLOAD_V3_SCHEMA_VERSION),
  dynos: z.array(runUploadDynoV3Schema).max(RUN_UPLOAD_LIMITS.dynos),
}).strict();

export const runUploadGitV4Schema = z
  .object({
    commit: optionalNullableString(RUN_UPLOAD_LIMITS.gitHashLength),
    branch: optionalNullableString(RUN_UPLOAD_LIMITS.gitBranchLength),
    userName: optionalNullableString(RUN_UPLOAD_LIMITS.gitUserNameLength),
    userEmail: optionalNullableString(RUN_UPLOAD_LIMITS.gitUserEmailLength),
    dirty: z.boolean().nullable(),
  })
  .strict();

export const RunUploadV4 = RunUploadV3.extend({
  schemaVersion: z.literal(RUN_UPLOAD_V4_SCHEMA_VERSION),
  git: runUploadGitV4Schema.nullable(),
}).strict();

const mcpNameString = z.string().min(1).max(RUN_UPLOAD_LIMITS.mcpNameLength);
const mcpCodeString = z.string().min(1).max(RUN_UPLOAD_LIMITS.mcpCodeLength);

/**
 * MCP mock lifecycle and call metadata for one job. Call inputs are never
 * uploaded. `callCount` is the true total; `calls` may be truncated.
 */
export const runUploadJobMcpV5Schema = z
  .object({
    ready: z.boolean(),
    finalized: z.boolean(),
    failures: z.array(mcpCodeString).max(RUN_UPLOAD_LIMITS.mcpFailuresPerJob),
    callCount: countSchema,
    calls: z
      .array(
        z
          .object({
            sequence: countSchema,
            server: mcpNameString,
            tool: mcpNameString,
            category: mcpCodeString,
          })
          .strict(),
      )
      .max(RUN_UPLOAD_LIMITS.mcpCallsPerJob),
  })
  .strict();

export const runUploadJobV5Schema = runUploadJobV3Schema
  .extend({
    /** Present only when the job's scenario declared MCP mocks. */
    mcp: runUploadJobMcpV5Schema.optional(),
  })
  .strict();

export const runUploadDynoV5Schema = runUploadDynoV2Schema
  .extend({
    jobs: z.array(runUploadJobV5Schema).max(RUN_UPLOAD_LIMITS.jobsPerDyno),
  })
  .strict();

export const RunUploadV5 = RunUploadV4.extend({
  schemaVersion: z.literal(RUN_UPLOAD_V5_SCHEMA_VERSION),
  dynos: z.array(runUploadDynoV5Schema).max(RUN_UPLOAD_LIMITS.dynos),
}).strict();

/**
 * The repository of the `origin` remote as `host/owner/repo`, for example
 * `github.com/dynobox/dynobox`. It has no scheme, credentials, port, or
 * `.git` suffix.
 */
export const runUploadGitRepositorySchema = z
  .string()
  .min(1)
  .max(RUN_UPLOAD_LIMITS.gitRepositoryLength)
  .regex(/^[^\s@:/]+(\/[^\s@:/]+)+$/, 'Expected host/owner/repo.');

export const runUploadGitV6Schema = runUploadGitV4Schema
  .extend({
    repository: runUploadGitRepositorySchema.nullable().optional(),
  })
  .strict();

export const RunUploadV6 = RunUploadV5.extend({
  schemaVersion: z.literal(RUN_UPLOAD_V6_SCHEMA_VERSION),
  git: runUploadGitV6Schema.nullable(),
}).strict();

/**
 * How a multi-turn job's conversation ran. Messages are never uploaded; only
 * who played the user, the turn limit, and each agent turn's duration.
 */
export const runUploadJobConversationV7Schema = z
  .object({
    user: z.discriminatedUnion('kind', [
      z.object({kind: z.literal('scripted')}).strict(),
      z
        .object({
          kind: z.literal('persona'),
          /** The harness that played the persona. */
          harness: z.string().min(1).max(RUN_UPLOAD_LIMITS.harnessIdLength),
          model: optionalNullableString(RUN_UPLOAD_LIMITS.modelLength),
        })
        .strict(),
    ]),
    /** Most agent turns the scenario allowed, including the first. */
    maxTurns: z.number().int().min(1).max(RUN_UPLOAD_LIMITS.conversationTurns),
    /** Agent turns that produced a result, in order. */
    turns: z
      .array(z.object({durationMs: durationMsSchema}).strict())
      .max(RUN_UPLOAD_LIMITS.conversationTurns),
  })
  .strict();

export const runUploadJobV7Schema = runUploadJobV5Schema
  .extend({
    /** Present only when the job's scenario declared a `user`. */
    conversation: runUploadJobConversationV7Schema.optional(),
  })
  .strict();

export const runUploadDynoV7Schema = runUploadDynoV2Schema
  .extend({
    jobs: z.array(runUploadJobV7Schema).max(RUN_UPLOAD_LIMITS.jobsPerDyno),
  })
  .strict();

export const RunUploadV7 = RunUploadV6.extend({
  schemaVersion: z.literal(RUN_UPLOAD_V7_SCHEMA_VERSION),
  dynos: z.array(runUploadDynoV7Schema).max(RUN_UPLOAD_LIMITS.dynos),
}).strict();

const httpHostString = z.string().min(1).max(RUN_UPLOAD_LIMITS.httpHostLength);

/**
 * The requests that a job's HTTP mocks answered. Each call has its URL path,
 * but never the query string, headers, or body. `callCount` is the true total;
 * `calls` may be truncated.
 */
export const runUploadJobHttpV8Schema = z
  .object({
    /** The hostnames that the scenario mocks. */
    hosts: z.array(httpHostString).max(RUN_UPLOAD_LIMITS.httpHostsPerJob),
    callCount: countSchema,
    calls: z
      .array(
        z
          .object({
            sequence: countSchema,
            method: z.string().min(1).max(RUN_UPLOAD_LIMITS.httpMethodLength),
            host: httpHostString,
            path: z.string().min(1).max(RUN_UPLOAD_LIMITS.httpPathLength),
            /** Null when the proxy recorded no response. */
            status: z.number().int().min(100).max(599).nullable(),
          })
          .strict(),
      )
      .max(RUN_UPLOAD_LIMITS.httpCallsPerJob),
  })
  .strict();

export const runUploadJobV8Schema = runUploadJobV7Schema
  .extend({
    /** Present only when the job's scenario declared HTTP mocks. */
    http: runUploadJobHttpV8Schema.optional(),
  })
  .strict();

export const runUploadDynoV8Schema = runUploadDynoV2Schema
  .extend({
    jobs: z.array(runUploadJobV8Schema).max(RUN_UPLOAD_LIMITS.jobsPerDyno),
  })
  .strict();

export const RunUploadV8 = RunUploadV7.extend({
  schemaVersion: z.literal(RUN_UPLOAD_SCHEMA_VERSION),
  dynos: z.array(runUploadDynoV8Schema).max(RUN_UPLOAD_LIMITS.dynos),
}).strict();

export const RunUpload = z.discriminatedUnion('schemaVersion', [
  RunUploadV2,
  RunUploadV3,
  RunUploadV4,
  RunUploadV5,
  RunUploadV6,
  RunUploadV7,
  RunUploadV8,
]);

export const RunSharingUpdate = z
  .object({
    public: z.boolean(),
  })
  .strict();

export const runJobArtifactKindSchema = z.enum(RUN_JOB_ARTIFACT_KINDS);

export const runJobArtifactSchema = z
  .object({
    kind: runJobArtifactKindSchema,
    contentType: z.string().min(1).max(RUN_ARTIFACT_LIMITS.contentTypeLength),
    /** Uncompressed byte size of the artifact payload. */
    byteSize: countSchema,
    /** Gzip-compressed byte size stored in object storage. */
    compressedByteSize: countSchema,
    /** ISO-8601 UTC timestamp when the artifact expires. */
    expiresAt: z.iso.datetime(),
  })
  .strict();

export type RunUploadStatus = (typeof RUN_UPLOAD_STATUS)[number];
export type RunUploadJobStatus = (typeof RUN_UPLOAD_JOB_STATUS)[number];
export type RunJobArtifactKind = (typeof RUN_JOB_ARTIFACT_KINDS)[number];
export type RunJobArtifact = z.infer<typeof runJobArtifactSchema>;
export type RunUploadTotalsV2 = z.infer<typeof runUploadTotalsV2Schema>;
export type RunUploadAssertionDefinitionV2 = z.infer<
  typeof runUploadAssertionDefinitionV2Schema
>;
export type RunUploadAssertionDisplayChildV2 = z.infer<
  typeof runUploadAssertionDisplayChildV2Schema
>;
export type RunUploadAssertionDisplayV2 = z.infer<
  typeof runUploadAssertionDisplayV2Schema
>;
export type RunUploadAssertionEvidenceV2 = z.infer<
  typeof runUploadAssertionEvidenceV2Schema
>;
export type RunUploadAssertionV2 = z.infer<typeof runUploadAssertionV2Schema>;
export type RunUploadJobV2 = z.infer<typeof runUploadJobV2Schema>;
export type RunUploadDynoV2 = z.infer<typeof runUploadDynoV2Schema>;
export type RunUploadV2 = z.infer<typeof RunUploadV2>;
export type RunUploadJobV3 = z.infer<typeof runUploadJobV3Schema>;
export type RunUploadDynoV3 = z.infer<typeof runUploadDynoV3Schema>;
export type RunUploadV3 = z.infer<typeof RunUploadV3>;
export type RunUploadGitV4 = z.infer<typeof runUploadGitV4Schema>;
export type RunUploadV4 = z.infer<typeof RunUploadV4>;
export type RunUploadJobMcpV5 = z.infer<typeof runUploadJobMcpV5Schema>;
export type RunUploadJobV5 = z.infer<typeof runUploadJobV5Schema>;
export type RunUploadDynoV5 = z.infer<typeof runUploadDynoV5Schema>;
export type RunUploadV5 = z.infer<typeof RunUploadV5>;
export type RunUploadGitV6 = z.infer<typeof runUploadGitV6Schema>;
export type RunUploadV6 = z.infer<typeof RunUploadV6>;
export type RunUploadJobConversationV7 = z.infer<
  typeof runUploadJobConversationV7Schema
>;
export type RunUploadJobV7 = z.infer<typeof runUploadJobV7Schema>;
export type RunUploadDynoV7 = z.infer<typeof runUploadDynoV7Schema>;
export type RunUploadV7 = z.infer<typeof RunUploadV7>;
export type RunUploadJobHttpV8 = z.infer<typeof runUploadJobHttpV8Schema>;
export type RunUploadJobV8 = z.infer<typeof runUploadJobV8Schema>;
export type RunUploadDynoV8 = z.infer<typeof runUploadDynoV8Schema>;
export type RunUploadV8 = z.infer<typeof RunUploadV8>;
export type RunUpload = z.infer<typeof RunUpload>;
export type RunUploadSchemaVersion = RunUpload['schemaVersion'];

export type RunUploadCreateInputV2 = z.input<typeof RunUploadV2>;
export type RunUploadCreateInputV3 = z.input<typeof RunUploadV3>;
export type RunUploadCreateInputV4 = z.input<typeof RunUploadV4>;
export type RunUploadCreateInputV5 = z.input<typeof RunUploadV5>;
export type RunUploadCreateInputV6 = z.input<typeof RunUploadV6>;
export type RunUploadCreateInputV7 = z.input<typeof RunUploadV7>;
export type RunUploadCreateInputV8 = z.input<typeof RunUploadV8>;

export type RunSharingUpdate = z.infer<typeof RunSharingUpdate>;

/** The git state of a run. `repository` is null before upload v6. */
export type RunGit = RunUploadGitV4 & {
  repository: string | null;
};

export type RunSummary = {
  id: string;
  url: string;
  createdAt: string;
  cliVersion: string;
  schemaVersion: RunUploadSchemaVersion;
  gitHash: string | null;
  git: RunGit | null;
  /** The path the CLI was pointed at when the run was created. */
  inputPath: string | null;
  status: RunUploadStatus;
  targetCount: number;
  dynoCount: number;
  /** Passed/failed job counts. */
  passCount: number;
  failCount: number;
  assertionCount: number;
  passedAssertionCount: number;
  failedAssertionCount: number;
  warningCount: number;
  durationMs: number;
  public: boolean;
};

export type RunAssertionDetail = {
  id: string;
  assertionId: string;
  label: string;
  type: string;
  passed: boolean;
  message: string | null;
  definition: RunUploadAssertionDefinitionV2 | null;
  display: RunUploadAssertionDisplayV2 | null;
  evidence: RunUploadAssertionEvidenceV2 | null;
};

/** The dyno a stored job belongs to. */
export type RunJobDynoRef = {
  dynoId: string;
  dynoPath: string;
  name: string | null;
  target: string;
};

export type RunJobDetail = {
  id: string;
  dyno: RunJobDynoRef;
  scenario: {
    id: string;
    name: string;
  };
  harness: {
    id: string;
    model: string | null;
    version: string | null;
  };
  iteration: number;
  status: RunUploadJobStatus;
  passed: boolean;
  durationMs: number;
  assertionCount: number;
  passedAssertionCount: number;
  failedAssertionCount: number;
  warningCount: number;
  diagnostics: string[];
  warnings: string[];
  /** MCP mock summary; null when the job declared no mocks. */
  mcp: RunUploadJobMcpV5 | null;
  /**
   * Multi-turn conversation summary; null for single-turn jobs and runs
   * uploaded before v7.
   */
  conversation: RunUploadJobConversationV7 | null;
  /**
   * The requests that HTTP mocks answered; null when the job declared no HTTP
   * mocks and for runs uploaded before v8.
   */
  http: RunUploadJobHttpV8 | null;
  assertions: RunAssertionDetail[];
  /**
   * Uploaded job artifacts visible to the run owner (for example, raw harness
   * transcripts). Omitted or empty for non-owners and older API responses.
   */
  artifacts?: RunJobArtifact[];
};

export type RunDetail = RunSummary & {
  isOwner: boolean;
  summary: RunUploadTotalsV2;
  jobs: RunJobDetail[];
};

export type TargetRunRef = {
  runId: string;
  createdAt: string;
  status: RunUploadStatus;
  harnesses: string[];
  /** Jobs of this target in the run. */
  jobCount: number;
  passedJobCount: number;
  /**
   * Jobs of this target in the run that stopped with a harness or setup
   * error before their checks ran.
   */
  errorJobCount: number;
};

/**
 * Aggregate health for one target — the thing being tested. Status and
 * counts come from the newest result of each dyno, scenario, and harness in
 * the recent runs, so a run of only some harnesses does not hide the others.
 * `recentRuns` is the short run history.
 */
export type TargetSummary = {
  target: string;
  status: RunUploadStatus;
  dynoCount: number;
  scenarioCount: number;
  jobCount: number;
  assertionCount: number;
  passedAssertionCount: number;
  failedAssertionCount: number;
  warningCount: number;
  lastRunId: string;
  lastRunAt: string;
  /** Per-run status for this target, newest first. */
  recentRuns: TargetRunRef[];
};

/** One dyno under a target, summarized from its most recent run. */
export type TargetDynoSummary = {
  /** Stable identifier for the dyno across runs (its authored path). */
  dynoId: string;
  dynoPath: string;
  name: string | null;
  target: string;
  status: RunUploadStatus;
  scenarioCount: number;
  jobCount: number;
  assertionCount: number;
  passedAssertionCount: number;
  failedAssertionCount: number;
  warningCount: number;
  lastRunId: string;
  lastRunAt: string;
};

/** One scenario's results within a dyno for a selected run. */
export type DynoScenarioResult = {
  scenarioId: string;
  scenarioName: string;
  status: RunUploadStatus;
  jobCount: number;
  passedJobCount: number;
  failedJobCount: number;
  assertionCount: number;
  passedAssertionCount: number;
  failedAssertionCount: number;
  warningCount: number;
  durationMs: number;
  jobs: RunJobDetail[];
};

/** A dyno's results scoped to a single selected run. */
export type DynoRunDetail = {
  runId: string;
  createdAt: string;
  status: RunUploadStatus;
  gitHash: string | null;
  cliVersion: string;
  harnesses: string[];
  scenarioCount: number;
  jobCount: number;
  assertionCount: number;
  passedAssertionCount: number;
  failedAssertionCount: number;
  warningCount: number;
  durationMs: number;
  scenarios: DynoScenarioResult[];
};

export type DynoRunRef = {
  runId: string;
  createdAt: string;
  status: RunUploadStatus;
  gitHash: string | null;
  gitBranch: string | null;
  /** True when the run had uncommitted changes; null when not known. */
  gitDirty: boolean | null;
  /** Harnesses that ran this dyno in the run. */
  harnesses: string[];
  /** Jobs of this dyno in the run. */
  jobCount: number;
  passedJobCount: number;
};

export type RunUploadJobRef = {
  /** Server-assigned UUID for the stored `run_jobs` row. */
  id: string;
  /** Authored dyno path from the uploaded run payload. */
  dynoPath: string;
  /** Local `jobId` submitted in the run upload payload. */
  jobId: string;
};

export type RunUploadResponse = {
  id: string;
  url: string;
  /**
   * Server-assigned IDs mapped back to each uploaded job. Used by the CLI to
   * attach per-job artifacts after creating the run.
   */
  jobs?: RunUploadJobRef[];
};

export type RunJobArtifactUploadResponse = {
  artifact: RunJobArtifact;
};

export type RunListResponse = {
  runs: RunSummary[];
};

export type RunDetailResponse = {
  run: RunDetail;
};

export type RunUpdateResponse = {
  run: RunSummary;
};

export type TargetListResponse = {
  targets: TargetSummary[];
};

export type TargetDetailResponse = {
  target: string;
  dynos: TargetDynoSummary[];
};

export type DynoDetailResponse = {
  dynoId: string;
  dynoPath: string;
  name: string | null;
  target: string;
  /** Runs that included this dyno, newest first (selector options). */
  runs: DynoRunRef[];
  /** The selected run's results, or null when the run has no data. */
  run: DynoRunDetail | null;
};

export * from './coverage.js';
export * from './telemetry.js';
