// docs: The CLI's two errors: `PhantomApiError` for an error answer from Phantom's server, and `CliError` (thrown by `die`) for anything else phantom refuses, with the exit status it ends with; each carries a code, which the JSON error on stderr names when stderr is not a terminal
export class PhantomApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PhantomApiError';
    this.status = status;
    this.code = code;
  }
}

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;

  constructor(message: string, code = 'cli_error', exitCode = 1) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function die(msg: string, code = 'cli_error', exitCode = 1): never {
  throw new CliError(msg, code, exitCode);
}
