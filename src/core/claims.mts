/**
 * What phantom tells people about Improve AI model. Copy that states one of these reads it from here, and
 * test/core/claims.test.ts fails when the README, the help or the code says something else.
 */
export const CLAIMS = {
  improveAiModel: {
    defaultSetting: 'off',
    retentionDays: 90,
  },
} as const;
