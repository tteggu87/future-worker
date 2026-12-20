import { z } from "zod";

export const MAX_VISUAL_SHOTS = 32;
export const MAX_VISUAL_BYTES = 1024 * 1024;
export const MAX_OVERVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_VISUAL_PIXELS = 24_000_000;
export const MAX_VISUAL_DIMENSION = 16_384;
export const VISUAL_QUALITY = 85;

const reservedWindowsName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
export const visualIdSchema = z.string().max(96).regex(/^[a-z0-9][a-z0-9_-]*$/)
  .refine((value) => !reservedWindowsName.test(value), "Use a portable identifier.");

export const visualRelativePathSchema = z.string().min(1).max(512).refine((value) =>
  value === "." || value.split("/").every((part) => part && part !== "." && part !== ".." &&
    !/[\\<>:"|?*\x00-\x1f\x7f]|[. ]$/.test(part) && !reservedWindowsName.test(part)),
  "Use a literal workspace-relative path with forward slashes.");

const originPathSchema = z.string().min(1).max(2048).refine((value) =>
  value.startsWith("/") && !value.startsWith("//") && !/[\\\x00-\x20\x7f]/.test(value),
  "Use an encoded, same-origin path beginning with one slash.");

const argvSchema = z.array(z.string().max(4096).regex(/^[^\x00-\x1f\x7f]*$/)).min(1).max(64)
  .refine((value) => Boolean(value[0]?.trim()), "Provide a nonempty executable.");

function distinct(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

const buildPathsSchema = z.array(visualRelativePathSchema).min(1).max(64)
  .refine(distinct, "Use distinct paths.");
const presetFields = {
  suite: visualIdSchema,
  cwd: visualRelativePathSchema.default("."),
  timeoutSec: z.number().int().min(1).max(900).default(180),
  build: z.strictObject({
    cmd: argvSchema,
    fingerprintPaths: buildPathsSchema.optional(),
    outputPaths: buildPathsSchema.optional()
  }).optional()
};

const frameDimensions = {
  width: z.number().int().min(1).max(4096),
  height: z.number().int().min(1).max(4096)
};
const validPixels = ({ width, height }: { width: number; height: number }) => width * height <= 8_000_000;

export const visualViewportSchema = z.strictObject({
  name: visualIdSchema,
  ...frameDimensions,
  deviceScaleFactor: z.literal(1)
}).refine(validPixels, "Viewport pixel count exceeds the supported limit.");

const captureDimensionsSchema = z.strictObject({
  name: visualIdSchema,
  width: z.number().int().min(1).max(MAX_VISUAL_DIMENSION),
  height: z.number().int().min(1).max(MAX_VISUAL_DIMENSION),
  deviceScaleFactor: z.literal(1)
}).refine(({ width, height }) => width * height <= MAX_VISUAL_PIXELS, "Capture pixel count exceeds the supported limit.");

export const visualShotAuditSchema = z.strictObject({
  consoleErrors: z.number().int().min(0).max(1_000_000),
  pageErrors: z.number().int().min(0).max(1_000_000),
  overflowX: z.boolean()
});

const commandPresetSchema = z.strictObject({
  ...presetFields,
  adapter: z.literal("command"),
  command: z.strictObject({ cmd: argvSchema }),
  allowedShots: z.array(visualIdSchema).min(1).max(MAX_VISUAL_SHOTS)
    .refine(distinct, "Use distinct shot IDs.")
});

const builtinWebPresetSchema = z.strictObject({
  ...presetFields,
  adapter: z.literal("builtin-web"),
  server: z.union([
    z.strictObject({ cmd: argvSchema, readyPath: originPathSchema.default("/"),
      timeoutSec: z.number().int().min(1).max(300).default(30) }),
    z.strictObject({ staticDir: visualRelativePathSchema })
  ]),
  routes: z.array(z.strictObject({
    id: visualIdSchema,
    path: originPathSchema,
    waitForSelector: z.string().trim().min(1).max(512).optional(),
    waitForNetworkIdle: z.boolean().optional(),
    fullPage: z.boolean().optional()
  })).min(1).max(MAX_VISUAL_SHOTS),
  viewports: z.array(z.strictObject({ name: visualIdSchema, ...frameDimensions })
    .refine(validPixels, "Viewport pixel count exceeds the supported limit.")).min(1).max(MAX_VISUAL_SHOTS)
}).superRefine(({ routes, viewports }, context) => {
  const routeIds = routes.map(({ id }) => id);
  const viewportIds = viewports.map(({ name }) => name);
  if (!distinct(routeIds)) context.addIssue({ code: "custom", path: ["routes"], message: "Use distinct route IDs." });
  if (!distinct(viewportIds)) context.addIssue({ code: "custom", path: ["viewports"], message: "Use distinct viewport names." });
  const shotIds = routeIds.flatMap((id) => viewportIds.map((name) => `${id}-${name}`));
  if (shotIds.length > MAX_VISUAL_SHOTS || !distinct(shotIds) ||
      shotIds.some((id) => !visualIdSchema.safeParse(id).success)) {
    context.addIssue({ code: "custom", path: ["routes"], message: `Route and viewport pairs must produce at most ${MAX_VISUAL_SHOTS} distinct, valid shot IDs.` });
  }
});

export const visualPresetSchema = z.discriminatedUnion("adapter", [commandPresetSchema, builtinWebPresetSchema]);
export const visualPresetRegistrySchema = z.record(visualIdSchema, visualPresetSchema)
  .refine((presets) => Object.keys(presets).length <= 64, "Use at most 64 visual presets per workspace.");
export const visualStageSchema = z.enum([
  "validating", "building", "capturing", "normalizing", "diffing", "publishing", "completed"
]);

const driveIdSchema = z.string().min(1).max(256).regex(/^[A-Za-z0-9_-]+$/);
const driveFileUrlSchema = z.string().regex(/^https:\/\/drive\.google\.com\/file\/d\/[A-Za-z0-9_-]+\/view$/);
export const visualDriveDeliveryFields = {
  drivePath: z.string().min(1).max(512).optional(),
  overviewFileName: z.string().regex(/^00-overview-[a-z0-9][a-z0-9_-]*\.webp$/).optional(),
  overviewFileId: driveIdSchema.optional(),
  overviewUrl: driveFileUrlSchema.optional()
};
const webpNameSchema = z.string().refine((value) => value.endsWith(".webp") &&
  visualIdSchema.safeParse(value.slice(0, -5)).success, "Use an approved shot ID with a .webp extension.");

export const visualAssetSchema = z.strictObject({
  id: visualIdSchema,
  fileName: webpNameSchema,
  viewport: captureDimensionsSchema,
  bytes: z.number().int().min(1).max(MAX_VISUAL_BYTES),
  quality: z.number().int().min(40).max(100),
  fullPage: z.boolean().optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  changed: z.boolean(),
  diffRatio: z.number().min(0).max(1).nullable().optional(),
  diffReason: z.string().min(1).max(128).optional(),
  driveFileId: driveIdSchema.optional(),
  driveUrl: driveFileUrlSchema.optional(),
  diffFileName: z.string().regex(/^diff-[a-z0-9][a-z0-9_-]*\.webp$/).optional(),
  diffDriveFileId: driveIdSchema.optional(),
  diffDriveUrl: driveFileUrlSchema.optional(),
  audit: visualShotAuditSchema.optional(),
  routeId: visualIdSchema.optional()
}).refine(({ id, fileName, diffFileName }) =>
  fileName === `${id}.webp` && (diffFileName === undefined || diffFileName === `diff-${id}.webp`),
  "Asset filename does not match the shot ID.");

export const visualResultSchema = z.strictObject({
  project: visualIdSchema,
  suite: visualIdSchema,
  adapter: z.enum(["builtin-web", "command"]),
  runId: z.uuid(),
  runFolder: z.string().regex(/^\d{8}-\d{4}-[a-f0-9]{8}$/),
  gitCommit: z.string().regex(/^[a-f0-9]{40}$/).nullable(),
  buildSkipped: z.boolean(),
  runtimeAudit: z.strictObject({
    consoleErrors: z.number().int().min(0),
    pageErrors: z.number().int().min(0),
    overflowXRoutes: z.array(visualIdSchema).max(MAX_VISUAL_SHOTS),
    status: z.enum(["available", "unavailable"]).optional()
  }),
  drive: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("skipped") }),
    z.strictObject({
      status: z.literal("published"),
      folderId: driveIdSchema,
      folderUrl: z.string().regex(/^https:\/\/drive\.google\.com\/drive\/folders\/[A-Za-z0-9_-]+$/),
      manifestFileId: driveIdSchema,
      latestFileId: driveIdSchema,
      ...visualDriveDeliveryFields,
      retention: z.strictObject({
        status: z.enum(["complete", "pending"]),
        retired: z.array(driveIdSchema).max(256)
      })
    })
  ]),
  assets: z.array(visualAssetSchema).min(1).max(MAX_VISUAL_SHOTS)
});

export type VisualPreset = z.infer<typeof visualPresetSchema>;
export type BuiltinWebPreset = Extract<VisualPreset, { adapter: "builtin-web" }>;
export type CommandPreset = Extract<VisualPreset, { adapter: "command" }>;
export type VisualViewport = z.infer<typeof visualViewportSchema>;
export type VisualShotAudit = z.infer<typeof visualShotAuditSchema>;
export type VisualStage = z.infer<typeof visualStageSchema>;
export type VisualAsset = z.infer<typeof visualAssetSchema>;
export type VisualResult = z.infer<typeof visualResultSchema>;

export function visualManifest(result: VisualResult) {
  const { drive: _delivery, ...capture } = result;
  return { schemaVersion: 2 as const, ...capture };
}

export interface VisualShotMetadata {
  viewport?: VisualViewport;
  fullPage?: boolean;
  audit?: VisualShotAudit;
  routeId?: string;
}
