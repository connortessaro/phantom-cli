// docs: `phantom docs`: opens Phantom's getting-started page in the browser at a terminal, and prints the link. Without a terminal it only prints the link
import { openUrl, out, type CommandInput } from '../core/helpers.mts';

export const DOCS_URL = 'https://phantom.codes/start';

export async function docsCommand(input: CommandInput): Promise<number> {
  const opened = Boolean(input.io.isTTY);
  if (opened) openUrl(DOCS_URL);
  out({ url: DOCS_URL, opened }, input.table, () => (opened ? `Opening ${DOCS_URL}` : DOCS_URL), input.io.stdout);
  return 0;
}
