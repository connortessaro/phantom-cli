import type { CommandInput } from '../core/helpers.mts';
import { CliError } from '../core/errors.mts';

export const mcpCommand = async (input: CommandInput): Promise<number> => {
  const { servePhantomMcp } = await import('@phantomcodes/mcp');
  try {
    await servePhantomMcp({ env: input.env, baseUrl: input.baseUrl });
  } catch (error) {
    if (error instanceof Error && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
      const refused = error as Error & { code: string; exitCode?: number };
      throw new CliError(refused.message, refused.code, refused.exitCode ?? 1);
    }
    throw error;
  }
  return 0;
};
