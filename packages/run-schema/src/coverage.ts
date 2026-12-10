import {z} from 'zod';

export const COVERAGE_MANIFEST_VERSION = 1 as const;

export const COVERAGE_LIMITS = {
  /** Maximum UTF-8 byte size for a single skill document snapshot. */
  maxDocBytes: 256 * 1024,
  /** Maximum total UTF-8 byte size across all skill document snapshots. */
  maxTotalBytes: 1024 * 1024,
  maxDocs: 32,
  maxMappings: 1_000,
  maxRefsPerMapping: 32,
  idLength: 128,
  titleLength: 256,
  skillNameLength: 128,
  labelLength: 256,
  subtitleLength: 256,
  pathLength: 512,
  noteLength: 1_000,
  quoteLength: 500,
  scenarioIdLength: 512,
  assertionIdLength: 512,
} as const;

export function splitCoverageDocLines(content: string): string[] {
  if (content.length === 0) return [];
  const normalized = content.replace(/\r\n?/g, '\n');
  const trimmed = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return trimmed.split('\n');
}

export function countCoverageDocLines(content: string): number {
  return splitCoverageDocLines(content).length;
}

const slugPattern = /^[A-Za-z0-9._-]+$/;
const sha256Pattern = /^[a-f0-9]{64}$/;

export const coverageRefSchema = z
  .object({
    doc: z.string().min(1).max(COVERAGE_LIMITS.idLength).regex(slugPattern),
    start: z.number().int().min(1),
    end: z.number().int().min(1),
    quote: z.string().min(1).max(COVERAGE_LIMITS.quoteLength).optional(),
  })
  .strict()
  .refine((ref) => ref.end >= ref.start, {
    message: 'Coverage ref end line must be greater than or equal to start.',
    path: ['end'],
  });

export const coverageDocManifestSchema = z
  .object({
    id: z.string().min(1).max(COVERAGE_LIMITS.idLength).regex(slugPattern),
    label: z.string().min(1).max(COVERAGE_LIMITS.labelLength).optional(),
    subtitle: z.string().min(1).max(COVERAGE_LIMITS.subtitleLength).optional(),
    path: z.string().min(1).max(COVERAGE_LIMITS.pathLength),
  })
  .strict();

export const coverageMappingManifestSchema = z
  .object({
    file: z.string().min(1).max(COVERAGE_LIMITS.pathLength),
    scenarioId: z.string().min(1).max(COVERAGE_LIMITS.scenarioIdLength),
    assertionId: z
      .string()
      .min(1)
      .max(COVERAGE_LIMITS.assertionIdLength)
      .optional(),
    assertionIndex: z.number().int().nonnegative().optional(),
    note: z.string().min(1).max(COVERAGE_LIMITS.noteLength).optional(),
    refs: z
      .array(coverageRefSchema)
      .min(1)
      .max(COVERAGE_LIMITS.maxRefsPerMapping),
  })
  .strict()
  .refine(
    (mapping) =>
      mapping.assertionId !== undefined || mapping.assertionIndex !== undefined,
    {
      message: 'Each mapping must set assertionId or assertionIndex.',
    },
  );

export const coverageManifestSchema = z
  .object({
    version: z.literal(COVERAGE_MANIFEST_VERSION),
    title: z.string().min(1).max(COVERAGE_LIMITS.titleLength).optional(),
    skillName: z
      .string()
      .min(1)
      .max(COVERAGE_LIMITS.skillNameLength)
      .optional(),
    docs: z
      .array(coverageDocManifestSchema)
      .min(1)
      .max(COVERAGE_LIMITS.maxDocs),
    mappings: z
      .array(coverageMappingManifestSchema)
      .max(COVERAGE_LIMITS.maxMappings),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < manifest.docs.length; i++) {
      const doc = manifest.docs[i]!;
      if (seen.has(doc.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate doc id "${doc.id}".`,
          path: ['docs', i, 'id'],
        });
      }
      seen.add(doc.id);
    }
    for (let i = 0; i < manifest.mappings.length; i++) {
      const mapping = manifest.mappings[i]!;
      for (let j = 0; j < mapping.refs.length; j++) {
        const ref = mapping.refs[j]!;
        if (!seen.has(ref.doc)) {
          ctx.addIssue({
            code: 'custom',
            message: `Unknown doc id "${ref.doc}".`,
            path: ['mappings', i, 'refs', j, 'doc'],
          });
        }
      }
    }
  });

export const coverageDocSnapshotSchema = z
  .object({
    id: z.string().min(1).max(COVERAGE_LIMITS.idLength).regex(slugPattern),
    label: z.string().min(1).max(COVERAGE_LIMITS.labelLength),
    subtitle: z.string().min(1).max(COVERAGE_LIMITS.subtitleLength).optional(),
    sha256: z.string().regex(sha256Pattern),
    lineCount: z.number().int().min(1),
    content: z.string().min(1),
  })
  .strict();

export const coverageMappingUploadSchema = z
  .object({
    file: z.string().min(1).max(COVERAGE_LIMITS.pathLength),
    scenarioId: z.string().min(1).max(COVERAGE_LIMITS.scenarioIdLength),
    compiledAssertionId: z
      .string()
      .min(1)
      .max(COVERAGE_LIMITS.assertionIdLength),
    assertionIndex: z.number().int().nonnegative(),
    note: z.string().min(1).max(COVERAGE_LIMITS.noteLength).optional(),
    refs: z
      .array(coverageRefSchema)
      .min(1)
      .max(COVERAGE_LIMITS.maxRefsPerMapping),
  })
  .strict();

export const coverageBundleSchema = z
  .object({
    version: z.literal(COVERAGE_MANIFEST_VERSION),
    title: z.string().min(1).max(COVERAGE_LIMITS.titleLength),
    skillName: z.string().min(1).max(COVERAGE_LIMITS.skillNameLength),
    docs: z
      .array(coverageDocSnapshotSchema)
      .min(1)
      .max(COVERAGE_LIMITS.maxDocs),
    mappings: z
      .array(coverageMappingUploadSchema)
      .max(COVERAGE_LIMITS.maxMappings),
  })
  .strict()
  .superRefine((bundle, ctx) => {
    const encoder = new TextEncoder();
    const lineCounts = new Map<string, number>();
    let totalBytes = 0;

    for (let i = 0; i < bundle.docs.length; i++) {
      const doc = bundle.docs[i]!;
      if (lineCounts.has(doc.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate doc id "${doc.id}".`,
          path: ['docs', i, 'id'],
        });
      }
      const bytes = encoder.encode(doc.content).byteLength;
      if (bytes > COVERAGE_LIMITS.maxDocBytes) {
        ctx.addIssue({
          code: 'custom',
          message: `Doc "${doc.id}" exceeds ${COVERAGE_LIMITS.maxDocBytes} bytes.`,
          path: ['docs', i, 'content'],
        });
      }
      const actualLineCount = countCoverageDocLines(doc.content);
      if (doc.lineCount !== actualLineCount) {
        ctx.addIssue({
          code: 'custom',
          message: `Doc "${doc.id}" lineCount (${doc.lineCount}) does not match content (${actualLineCount}).`,
          path: ['docs', i, 'lineCount'],
        });
      }
      totalBytes += bytes;
      lineCounts.set(doc.id, actualLineCount);
    }

    if (totalBytes > COVERAGE_LIMITS.maxTotalBytes) {
      ctx.addIssue({
        code: 'custom',
        message: `Total coverage docs exceed ${COVERAGE_LIMITS.maxTotalBytes} bytes.`,
        path: ['docs'],
      });
    }

    for (let i = 0; i < bundle.mappings.length; i++) {
      const mapping = bundle.mappings[i]!;
      for (let j = 0; j < mapping.refs.length; j++) {
        const ref = mapping.refs[j]!;
        const maxLine = lineCounts.get(ref.doc);
        if (maxLine === undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `Unknown doc id "${ref.doc}".`,
            path: ['mappings', i, 'refs', j, 'doc'],
          });
        } else if (ref.end > maxLine) {
          ctx.addIssue({
            code: 'custom',
            message: `Ref end line ${ref.end} exceeds doc "${ref.doc}" line count (${maxLine}).`,
            path: ['mappings', i, 'refs', j, 'end'],
          });
        }
      }
    }
  });

export type CoverageRef = z.infer<typeof coverageRefSchema>;
export type CoverageDocManifest = z.infer<typeof coverageDocManifestSchema>;
export type CoverageMappingManifest = z.infer<
  typeof coverageMappingManifestSchema
>;
export type CoverageManifest = z.infer<typeof coverageManifestSchema>;
export type CoverageDocSnapshot = z.infer<typeof coverageDocSnapshotSchema>;
export type CoverageMappingUpload = z.infer<typeof coverageMappingUploadSchema>;
export type CoverageBundle = z.infer<typeof coverageBundleSchema>;

export function parseCoverageManifest(input: unknown): CoverageManifest {
  return coverageManifestSchema.parse(input);
}

export function parseCoverageBundle(input: unknown): CoverageBundle {
  return coverageBundleSchema.parse(input);
}
