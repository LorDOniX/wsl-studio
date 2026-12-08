/** Kódy chyb sdílené mezi serverem a klientem. */
export const ERROR_CODES = [
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'RATE_LIMITED',
  'INTERNAL',
  'HOST_NOT_ALLOWED',
  'ORIGIN_NOT_ALLOWED',
  'INVALID_TOKEN',
  'INVALID_TICKET',
  'PATH_INVALID',
  'PATH_OUTSIDE_ROOT',
  'NOT_A_DIRECTORY',
  'PROJECT_NOT_FOUND',
  'PROJECT_EXISTS',
  'SESSION_NOT_FOUND',
  'SESSION_LIMIT',
  'SESSION_EXITED',
  'TMUX_UNAVAILABLE',
  'PTY_UNAVAILABLE',
  'SLOW_CLIENT',
  'CONFIRMATION_REQUIRED',
  'REVISION_CONFLICT',
  'SYMLINK_NOT_SUPPORTED',
  'ENTRY_EXISTS',
  'NOT_A_FILE',
  'READ_ONLY_PATH',
  'FILE_TOO_LARGE',
  'NOT_TEXT',
  'SCRIPT_NOT_FOUND',
  'NO_PACKAGE_JSON',
  'RUN_NOT_FOUND',
  'RUN_ACTIVE',
  'PORT_IN_USE',
  'PORT_NOT_ALLOWED',
  'CONFIG_NOT_FOUND',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
  };
}
