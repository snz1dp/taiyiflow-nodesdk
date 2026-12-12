export const SkillSource = {
  WORKSPACE: "workspace",
  USER: "user",
  COMPAT: "compat",
  BUNDLED: "bundled",
  PLATFORM: "platform",
} as const;

export type SkillSource = (typeof SkillSource)[keyof typeof SkillSource];

export const SkillSyncMode = {
  DISABLED: "DISABLED",
  CONFIRM: "CONFIRM",
  AUTO: "AUTO",
} as const;

export type SkillSyncMode = (typeof SkillSyncMode)[keyof typeof SkillSyncMode];

export const SkillSyncStatus = {
  DISABLED: "DISABLED",
  CONFIRMATION_REQUIRED: "CONFIRMATION_REQUIRED",
  INSTALLED: "INSTALLED",
  REJECTED: "REJECTED",
} as const;

export type SkillSyncStatus = (typeof SkillSyncStatus)[keyof typeof SkillSyncStatus];
