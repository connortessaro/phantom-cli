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

export const ROUTING_NOTICE = 'Hosted routing sends messages and tool results to PHANTOM even when Improve AI model is off.';
