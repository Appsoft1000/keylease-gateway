#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  acquireCommand,
  DEFAULT_INDEX_TIMEOUT_MS,
  envCommand,
  quoteCommand,
  type AcquireArgs,
  type AcquireDeps,
  type EnvArgs,
  type EnvDeps,
  type NetworkArgs,
  type QuoteArgs,
  type QuoteDeps,
} from './commands/lease.js';
import { statusCommand, type StatusArgs, type StatusDeps } from './commands/status.js';
import { decodeCommand, type DecodeArgs } from './commands/decode.js';
import {
  releaseCommand,
  revokeCommand,
  settleCommand,
  useCallCommand,
  type ReleaseArgs,
  type RevokeArgs,
  type RevokeDeps,
  type SettleArgs,
  type SettleDeps,
  type UseCallArgs,
  type UseCallDeps,
} from './commands/lifecycle.js';
import {
  configCommand,
  whoamiCommand,
  type ConfigArgs,
  type ConfigCommandDeps,
  type WhoamiArgs,
  type WhoamiDeps,
} from './commands/config.js';
import {
  exportSessionsCommand,
  importSessionsCommand,
  sessionsCommand,
  type ExportSessionsArgs,
  type ExportSessionsDeps,
  type ImportSessionsArgs,
  type ImportSessionsDeps,
  type SessionsArgs,
  type SessionsDeps,
} from './commands/sessions.js';
import {
  servicesCommand,
  DEFAULT_SERVICES_LIMIT,
  MAX_SERVICES_LIMIT,
  type ServicesArgs,
  type ServicesDeps,
} from './commands/services.js';
import {
  registerServiceCommand,
  setServiceActiveCommand,
  type RegisterServiceArgs,
  type RegisterServiceDeps,
  type SetServiceActiveArgs,
  type SetServiceActiveDeps,
} from './commands/provider.js';
import {
  completionsCommand,
  COMPLETION_SHELLS,
  isCompletionShell,
  type CompletionsArgs,
} from './commands/completions.js';
import {
  doctorCommand,
  type DoctorArgs,
  type DoctorDeps,
} from './commands/doctor.js';
import {
  loadConfigFile,
  resolveConfig,
  type KeyleaseConfigFile,
  type ResolvedConfig,
} from './config.js';
import { CliError } from './errors.js';
import { renderError } from './error-renderer.js';
import { createDebugLogger, elapsedMs, noopLogger, redactUrl, type Logger } from './logger.js';
import { validateServiceId, TransactionInterruptedError, MAX_POLL_INTERVAL_MS, MIN_POLL_INTERVAL_MS } from './client/soroban.js';

export { CliError, redactToken } from './errors.js';

export const MAX_CALLS = 1_000_000;
export const MAX_DURATION = 31_536_000;

export const CLI_NAME = 'keylease';
export const CLI_VERSION = (await import('../package.json', { with: { type: 'json' } })).default.version as string;

/** Maximum lease duration in seconds (365 days). */
export const MAX_DURATION_SECONDS = 365 * 24 * 60 * 60;

/** Minimum lease duration in seconds; matches keylease-core's `MIN_LEASE_DURATION`. */
export const MIN_DURATION_SECONDS = 60;

export interface CliIo {
  out(line?: string): void;
  err(line?: string): void;
}

export type CommandName =
  | 'acquire'
  | 'quote'
  | 'env'
  | 'status'
  | 'decode-token'
  | 'settle'
  | 'revoke'
  | 'use-call'
  | 'release'
  | 'whoami'
  | 'config'
  | 'sessions'
  | 'services'
  | 'set-service-active'
  | 'register-service'
  | 'completions'
  | 'doctor';

export type Invocation =
  | { command: 'help' }
  | { command: 'version' }
  | { command: 'acquire'; args: AcquireArgs }
  | { command: 'quote'; args: QuoteArgs }
  | { command: 'env'; args: EnvArgs }
  | { command: 'status'; args: StatusArgs }
  | { command: 'decode-token'; args: DecodeArgs }
  | { command: 'settle'; args: SettleArgs }
  | { command: 'revoke'; args: RevokeArgs }
  | { command: 'use-call'; args: UseCallArgs }
  | { command: 'release'; args: ReleaseArgs }
  | { command: 'whoami'; args: WhoamiArgs }
  | { command: 'config'; args: ConfigArgs }
  | { command: 'sessions'; args: SessionsArgs }
  | { command: 'export-sessions'; args: ExportSessionsArgs }
  | { command: 'import-sessions'; args: ImportSessionsArgs }
  | { command: 'services'; args: ServicesArgs }
  | { command: 'set-service-active'; args: SetServiceActiveArgs }
  | { command: 'register-service'; args: RegisterServiceArgs }
  | { command: 'doctor'; args: DoctorArgs }
  | { command: 'completions'; args: CompletionsArgs };

export interface RunDeps {
  acquire?: AcquireDeps;
  quote?: QuoteDeps;
  env?: EnvDeps;
  status?: StatusDeps;
  settle?: SettleDeps;
  revoke?: RevokeDeps;
  'use-call'?: UseCallDeps;
  release?: unknown;
  whoami?: WhoamiDeps;
  configCommand?: ConfigCommandDeps;
  sessions?: SessionsDeps;
  'export-sessions'?: ExportSessionsDeps;
  'import-sessions'?: ImportSessionsDeps;
  services?: ServicesDeps;
  'set-service-active'?: SetServiceActiveDeps;
  setServiceActive?: SetServiceActiveDeps;
  'register-service'?: RegisterServiceDeps;
  doctor?: DoctorDeps;
  /** Directory holding `.keyleaserc.json` (default: `process.cwd()`). */
  cwd?: string;
  /** Environment consulted for `KEYLEASE_*` config (default: `process.env`). */
  environment?: Record<string, string | undefined>;
  /** Pre-loaded `.keyleaserc.json` contents, skipping disk reads. */
  config?: KeyleaseConfigFile;
  /** Sink for `--verbose` debug lines (default: stderr). Unused without `--verbose`. */
  logger?: Logger;
}

const OPTION_SPEC = {
  service: { type: 'string' },
  price: { type: 'string' },
  calls: { type: 'string' },
  count: { type: 'string' },
  duration: { type: 'string' },
  secret: { type: 'string' },
  lease: { type: 'string', multiple: true },
  remove: { type: 'string', multiple: true },
  active: { type: 'string' },
  start: { type: 'string' },
  limit: { type: 'string' },
  fee: { type: 'string' },
  timeout: { type: 'string' },
  'poll-interval': { type: 'string' },
  'index-timeout': { type: 'string' },
  'wait-for-index': { type: 'boolean' },
  'include-tokens': { type: 'boolean' },
  output: { type: 'string' },
  replace: { type: 'boolean' },
  token: { type: 'string' },
  network: { type: 'string' },
  rpc: { type: 'string' },
  contract: { type: 'string' },
  file: { type: 'string' },
  'dry-run': { type: 'boolean' },
  json: { type: 'boolean' },
  'check-chain': { type: 'boolean' },
  prune: { type: 'boolean' },
  verbose: { type: 'boolean' },
  quiet: { type: 'boolean' },
  all: { type: 'boolean' },
  unset: { type: 'boolean' },
  export: { type: 'boolean' },
  yes: { type: 'boolean' },
  force: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

type ParsedOptions = {
  [K in keyof typeof OPTION_SPEC]?: (typeof OPTION_SPEC)[K] extends {
    type: 'string';
    multiple: true;
  }
    ? string[]
    : (typeof OPTION_SPEC)[K]['type'] extends 'string'
      ? string
      : boolean;
};

/** Levenshtein edit distance between two strings (case-insensitive). */
export function editDistance(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  const previous = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i += 1) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let j = 1; j <= right.length; j += 1) {
      const saved = previous[j]!;
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      previous[j] = Math.min(
        previous[j]! + 1,
        previous[j - 1]! + 1,
        diagonal + cost,
      );
      diagonal = saved;
    }
  }
  return previous[right.length]!;
}

/**
 * Returns up to `max` candidates within `threshold` edits of `input`,
 * closest first. Ties keep the candidate order.
 */
export function closestSuggestions(
  input: string,
  candidates: readonly string[],
  threshold = 2,
  max = 2,
): string[] {
  return candidates
    .map((candidate, index) => ({ candidate, index, distance: editDistance(input, candidate) }))
    .filter((entry) => entry.distance <= threshold)
    .sort((a, b) => a.distance - b.distance || a.index - b.index)
    .slice(0, max)
    .map((entry) => entry.candidate);
}

function formatSuggestion(candidates: readonly string[]): string {
  if (candidates.length === 0) return '';
  const quoted = candidates.map((candidate) => `"${candidate}"`);
  return ` Did you mean ${quoted.join(' or ')}?`;
}

const KNOWN_COMMANDS = [
  'acquire',
  'quote',
  'env',
  'status',
  'decode-token',
  'settle',
  'revoke',
  'use-call',
  'release',
  'whoami',
  'config',
  'sessions',
  'export-sessions',
  'import-sessions',
  'services',
  'set-service-active',
  'register-service',
  'doctor',
  'completions',
  'help',
  'version',
] as const;

function knownOptionNames(): string[] {
  return Object.keys(OPTION_SPEC).map((name) => `--${name}`);
}

function readOptions(args: string[]): { values: ParsedOptions; positionals: string[] } {
  try {
    const parsed = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: OPTION_SPEC,
    });
    return { values: parsed.values as ParsedOptions, positionals: parsed.positionals };
  } catch (error) {
    let message = error instanceof Error ? error.message : String(error);
    const unknown = /Unknown option '([^']+)'/i.exec(message)?.[1];
    if (unknown !== undefined) {
      const suggestions = closestSuggestions(unknown, knownOptionNames());
      message += formatSuggestion(suggestions);
    }
    throw new CliError(message, 'parse_error');
  }
}

function requireString(values: ParsedOptions, name: keyof ParsedOptions): string {
  const raw = values[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CliError(`--${name} is required`, 'missing_option');
  }
  return value;
}

function optionalString(values: ParsedOptions, name: keyof ParsedOptions): string | undefined {
  const raw = values[name];
  if (Array.isArray(raw) && raw.length > 1) {
    throw new CliError(`--${name} may only be specified once here`, 'invalid_option');
  }
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new CliError(`--${name} is required`, 'missing_option');
  }
  return value;
}

function splitIdList(raw: string | string[] | undefined, name: keyof ParsedOptions): string[] {
  if (raw === undefined) return [];
  const valuesToSplit = Array.isArray(raw) ? raw : [raw];
  const ids = valuesToSplit.flatMap((value) => value.split(',').map((id) => id.trim()));
  if (ids.some((id) => id.length === 0)) {
    throw new CliError(`--${name} must contain non-empty lease IDs`, 'invalid_option');
  }
  return [...new Set(ids)];
}

function requireLeaseIds(values: ParsedOptions): string[] {
  if (values.lease === undefined) throw new CliError('--lease is required', 'missing_option');
  return splitIdList(values.lease, 'lease');
}

function parseStrictBoolean(raw: string, name: keyof ParsedOptions): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new CliError(`--${name} must be "true" or "false", got "${raw}"`, 'invalid_option');
}

function optionalNonNegativeInt(values: ParsedOptions, name: keyof ParsedOptions): number | undefined {
  const raw = optionalString(values, name);
  if (raw === undefined) return undefined;
  if (!/^[0-9]+$/.test(raw)) {
    throw new CliError(`--${name} must be a non-negative integer, got "${raw}"`, 'invalid_option');
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new CliError(`--${name} must be a non-negative integer, got "${raw}"`, 'invalid_option');
  }
  return parsed;
}

function requirePositiveInt(values: ParsedOptions, name: keyof ParsedOptions): number {
  const raw = requireString(values, name);
  return parsePositiveInt(raw, name);
}

function optionalPositiveInt(values: ParsedOptions, name: keyof ParsedOptions): number | undefined {
  const raw = optionalString(values, name);
  return raw === undefined ? undefined : parsePositiveInt(raw, name);
}

function parsePositiveInt(raw: string, name: keyof ParsedOptions): number {
  if (!/^[0-9]+$/.test(raw)) {
    throw new CliError(`--${name} must be a positive integer, got "${raw}"`, 'invalid_option');
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new CliError(`--${name} must be a positive integer, got "${raw}"`, 'invalid_option');
  }
  return parsed;
}

function parsePollIntervalMs(values: ParsedOptions): number | undefined {
  const raw = optionalString(values, 'poll-interval');
  if (raw === undefined) return undefined;
  const range = `${MIN_POLL_INTERVAL_MS}-${MAX_POLL_INTERVAL_MS} ms`;
  if (!/^[0-9]+$/.test(raw)) {
    throw new CliError(`--poll-interval must be an integer from ${range}, got "${raw}"`, 'invalid_option');
  }
  const parsed = Number(raw);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_POLL_INTERVAL_MS ||
    parsed > MAX_POLL_INTERVAL_MS
  ) {
    throw new CliError(`--poll-interval must be an integer from ${range}, got "${raw}"`, 'invalid_option');
  }
  return parsed;
}

function requireDuration(values: ParsedOptions): number {
  const duration = requirePositiveInt(values, 'duration');
  if (duration < MIN_DURATION_SECONDS) {
    throw new CliError(
      `--duration must be at least ${MIN_DURATION_SECONDS} seconds, got ${duration}`,
      'invalid_option',
    );
  }
  if (duration > MAX_DURATION_SECONDS) {
    throw new CliError(
      `--duration must not exceed ${MAX_DURATION_SECONDS} seconds (365 days), got ${duration}`,
      'invalid_option',
    );
  }
  return duration;
}

function parseIndexTimeoutMs(values: ParsedOptions): number | undefined {
  const raw = optionalString(values, 'index-timeout');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const msMatch = /^([0-9]+)ms$/i.exec(trimmed);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (!Number.isSafeInteger(ms) || ms <= 0) {
      throw new CliError(`--index-timeout must be a positive duration, got "${raw}"`, 'invalid_option');
    }
    return ms;
  }
  const sMatch = /^([0-9]+(?:\.[0-9]+)?)s$/i.exec(trimmed);
  if (sMatch) {
    const ms = Math.round(Number(sMatch[1]) * 1000);
    if (!Number.isSafeInteger(ms) || ms <= 0) {
      throw new CliError(`--index-timeout must be a positive duration, got "${raw}"`, 'invalid_option');
    }
    return ms;
  }
  if (/^[0-9]+$/.test(trimmed)) {
    const ms = Number(trimmed);
    if (!Number.isSafeInteger(ms) || ms <= 0) {
      throw new CliError(`--index-timeout must be a positive duration, got "${raw}"`, 'invalid_option');
    }
    return ms;
  }
  throw new CliError(
    `--index-timeout must be a positive duration (e.g. 30s, 500ms, or milliseconds), got "${raw}"`,
    'invalid_option',
  );
}

function validateRpcUrl(url: string): void {
  // Validate RPC URL at parse time to catch typos early
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError(`invalid --rpc URL "${url}": must be a valid URL`, 'invalid_option');
  }

  const scheme = parsed.protocol;
  if (scheme !== 'http:' && scheme !== 'https:') {
    throw new CliError(
      `invalid --rpc URL "${url}": scheme must be http: or https:, got ${scheme}`,
      'invalid_option',
    );
  }

  // Allow http: only for localhost/127.0.0.1
  if (scheme === 'http:') {
    const hostname = parsed.hostname;
    if (
      hostname !== 'localhost' &&
      hostname !== '127.0.0.1' &&
      hostname !== '::1' &&
      hostname !== '[::1]'
    ) {
      throw new CliError(
        `invalid --rpc URL "${url}": http: is only allowed for localhost, not ${hostname}`,
        'invalid_option',
      );
    }
  }
}

function networkArgs(values: ParsedOptions): {
  network?: string | undefined;
  rpc?: string | undefined;
  contract?: string | undefined;
} {
  const rpc = optionalString(values, 'rpc');
  if (rpc !== undefined) {
    validateRpcUrl(rpc);
  }
  
  return {
    network: optionalString(values, 'network'),
    rpc,
    contract: optionalString(values, 'contract'),
  };
}

function transactionArgs(values: ParsedOptions): {
  network?: string | undefined;
  rpc?: string | undefined;
  contract?: string | undefined;
  fee?: number | undefined;
  timeout?: number | undefined;
  pollIntervalMs?: number | undefined;
} {
  const pollIntervalMs = parsePollIntervalMs(values);
  return {
    ...networkArgs(values),
    fee: optionalPositiveInt(values, 'fee'),
    timeout: optionalPositiveInt(values, 'timeout'),
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
  };
}

function ensureNoPositionals(positionals: string[]): void {
  const first = positionals[0];
  if (first !== undefined) {
    throw new CliError(`unexpected argument "${first}"`, 'unexpected_argument');
  }
}

export interface ParseOptions {
  /** Service id from `.keyleaserc.json` or `KEYLEASE_SERVICE` when `--service` is absent. */
  defaultService?: string | undefined;
}

/** Resolves `--service`, falling back to the configured default service. */
function serviceFrom(values: ParsedOptions, options: ParseOptions): string {
  const flag = optionalString(values, 'service');
  if (flag !== undefined) return flag;
  const fallback = options.defaultService;
  if (fallback !== undefined && fallback.length > 0) return fallback;
  throw new CliError(
    '--service is required (or set "defaultService" in .keyleaserc.json)',
    'missing_option',
  );
}

/**
 * Validates `--service` against the contract's documented length and charset
 * rules before any RPC or signing work is attempted. Mirrors
 * `validate_service_id` in keylease-core: 1-64 ASCII letters, digits, `-`,
 * `_` or `.`, with no whitespace. Values are never trimmed.
 */
function requireValidService(service: string | undefined): void {
  if (service === undefined || service.length === 0) return;
  try {
    validateServiceId(service);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(`--service: ${message}`, 'invalid_option');
  }
}

/**
 * Turns a raw argv slice into a typed invocation. Pure and side-effect free so
 * CLI parameter parsing can be unit tested directly.
 */
export function parseArgv(argv: string[], options: ParseOptions = {}): Invocation {
  let normalized = argv;
  // --quiet is global and may appear before the command name.
  if (normalized[0] === '--quiet') {
    normalized = [...normalized.slice(1), '--quiet'];
  }
  const [rawCommand, ...rest] = normalized;

  if (rawCommand === undefined || rawCommand === 'help' || rawCommand === '--help' || rawCommand === '-h') {
    return { command: 'help' };
  }
  if (rawCommand === 'version' || rawCommand === '--version' || rawCommand === '-V') {
    return { command: 'version' };
  }

  const { values, positionals } = readOptions(rest);
  if (values.help === true) {
    return { command: 'help' };
  }

  switch (rawCommand) {
    case 'acquire': {
      ensureNoPositionals(positionals);
      const dryRun = values['dry-run'] === true;
      const secret = optionalString(values, 'secret');
      const calls = requirePositiveInt(values, 'calls');
      const duration = requireDuration(values);
      const service = serviceFrom(values, options);
      requireValidService(service);
      const indexTimeoutMs = parseIndexTimeoutMs(values);
      if (calls > MAX_CALLS) {
        throw new CliError(`--calls cannot exceed ${MAX_CALLS}, got ${calls}`, 'invalid_option');
      }
      if (duration > MAX_DURATION) {
        throw new CliError(
          `--duration cannot exceed ${MAX_DURATION} seconds (365 days), got ${duration}`,
          'invalid_option',
        );
      }
      if (!dryRun && secret === undefined) {
        throw new CliError('--secret is required unless --dry-run is set', 'missing_option');
      }
      const args: AcquireArgs = {
        ...transactionArgs(values),
        service,
        calls,
        duration,
        secret,
        dryRun,
        waitForIndex: values['wait-for-index'] === true,
        indexTimeoutMs: indexTimeoutMs ?? DEFAULT_INDEX_TIMEOUT_MS,
        json: values.json === true,
        quiet: values.quiet === true,
      };
      return { command: 'acquire', args };
    }
    case 'quote': {
      ensureNoPositionals(positionals);
      const all = values.all === true;
      if (all && optionalString(values, 'service') !== undefined) {
        throw new CliError('--service cannot be used with --all', 'invalid_option');
      }
      if (all) {
        return {
          command: 'quote',
          args: {
            ...networkArgs(values),
            all: true,
            calls: optionalPositiveInt(values, 'calls') ?? 1,
            json: values.json === true,
          },
        };
      }
      const service = serviceFrom(values, options);
      requireValidService(service);
      return {
        command: 'quote',
        args: {
          ...networkArgs(values),
          service,
          calls: requirePositiveInt(values, 'calls'),
          all: false,
          json: values.json === true,
        },
      };
    }
    case 'env': {
      ensureNoPositionals(positionals);
      const unset = values.unset === true;
      // --unset removes every KeyLease-managed key, so no service is needed.
      const service = unset
        ? (optionalString(values, 'service') ?? options.defaultService ?? '')
        : serviceFrom(values, options);
      if (service) requireValidService(service);
      const args: EnvArgs = {
        service,
        file: optionalString(values, 'file') ?? '.env',
        json: values.json === true,
        ...(values.quiet === true ? { quiet: true } : {}),
        ...(unset ? { unset: true } : {}),
        ...(values.export === true ? { export: true } : {}),
      };
      return { command: 'env', args };
    }
    case 'status': {
      ensureNoPositionals(positionals);
      const args: StatusArgs = {
        ...networkArgs(values),
        lease: optionalString(values, 'lease'),
        token: optionalString(values, 'token'),
        checkChain: values['check-chain'] === true,
        json: values.json === true,
      };
      if (values.all === true) {
        if (args.lease || args.token || args.checkChain) {
          throw new CliError(
            '--all cannot be combined with --lease, --token or --check-chain',
            'invalid_option',
          );
        }
        return { command: 'status', args: { ...args, all: true } };
      }
      if (!args.lease && !args.token) {
        throw new CliError('status requires either --lease <id> or --token <session-token>', 'missing_option');
      }
      if (args.checkChain && !args.token) {
        throw new CliError('--check-chain requires --token <session-token>', 'invalid_option');
      }
      return { command: 'status', args };
    }
    case 'decode-token': {
      const token = positionals[0];
      if (token === undefined) {
        throw new CliError('decode-token requires a token argument', 'missing_option');
      }
      if (positionals.length > 1) {
        throw new CliError(`unexpected argument "${positionals[1]}"`, 'unexpected_argument');
      }
      return { command: 'decode-token', args: { token, json: values.json === true } };
    }
    case 'settle': {
      ensureNoPositionals(positionals);
      return {
        command: 'settle',
        args: {
          ...transactionArgs(values),
          lease: requireLeaseIds(values),
          secret: requireString(values, 'secret'),
          json: values.json === true,
          ...(values.yes === true ? { yes: true } : {}),
        },
      };
    }
    case 'revoke': {
      ensureNoPositionals(positionals);
      return {
        command: 'revoke',
        args: {
          ...transactionArgs(values),
          lease: requireLeaseIds(values),
          secret: requireString(values, 'secret'),
          json: values.json === true,
          ...(values.yes === true ? { yes: true } : {}),
        },
      };
    }
    case 'use-call': {
      ensureNoPositionals(positionals);
      const pollIntervalMs = parsePollIntervalMs(values);
      return {
        command: 'use-call',
        args: {
          ...networkArgs(values),
          lease: requireString(values, 'lease'),
          count: requirePositiveInt(values, 'count'),
          secret: requireString(values, 'secret'),
          json: values.json === true,
          ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
        },
      };
    }
    case 'release': {
      ensureNoPositionals(positionals);
      const pollIntervalMs = parsePollIntervalMs(values);
      return {
        command: 'release',
        args: {
          ...networkArgs(values),
          lease: requireString(values, 'lease'),
          secret: requireString(values, 'secret'),
          json: values.json === true,
          ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
        },
      };
    }
    case 'whoami': {
      ensureNoPositionals(positionals);
      return {
        command: 'whoami',
        args: {
          ...networkArgs(values),
          secret: optionalString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'config': {
      const action = positionals[0];
      if (action === undefined) {
        throw new CliError(
          'config requires a subcommand (supported: show, init)',
          'missing_option',
        );
      }
      if (positionals.length > 1) {
        throw new CliError(`unexpected argument "${positionals[1]}"`, 'unexpected_argument');
      }
      if (action === 'show') {
        if (values.force === true) {
          throw new CliError('--force is only valid with "config init"', 'invalid_option');
        }
        return {
          command: 'config',
          args: {
            action: 'show',
            ...networkArgs(values),
            service: optionalString(values, 'service'),
            json: values.json === true,
            force: false,
          },
        };
      }
      if (action === 'init') {
        if (values.json === true) {
          throw new CliError('--json is only valid with "config show"', 'invalid_option');
        }
        return {
          command: 'config',
          args: {
            action: 'init',
            ...networkArgs(values),
            service: optionalString(values, 'service'),
            json: false,
            force: values.force === true,
          },
        };
      }
      throw new CliError(
        `unknown config subcommand "${action}" (expected show or init)`,
        'unknown_command',
      );
    }
    case 'sessions': {
      ensureNoPositionals(positionals);
      const remove = splitIdList(values.remove, 'remove');
      if (values.prune === true && remove.length > 0) {
        throw new CliError('--prune cannot be combined with --remove', 'invalid_option');
      }
      return {
        command: 'sessions',
        args: {
          prune: values.prune === true,
          ...(remove.length > 0 ? { remove } : {}),
          json: values.json === true,
        },
      };
    }
    case 'export-sessions': {
      ensureNoPositionals(positionals);
      return {
        command: 'export-sessions',
        args: {
          includeTokens: values['include-tokens'] === true,
          output: optionalString(values, 'output'),
          json: values.json === true,
        },
      };
    }
    case 'import-sessions': {
      ensureNoPositionals(positionals);
      return {
        command: 'import-sessions',
        args: {
          file: requireString(values, 'file'),
          replace: values.replace === true,
          json: values.json === true,
        },
      };
    }
    case 'services': {
      const subcommand = positionals[0];
      if (subcommand !== undefined && subcommand !== 'list') {
        throw new CliError(`unexpected argument "${subcommand}"`, 'unexpected_argument');
      }
      if (positionals.length > 1) {
        throw new CliError(`unexpected argument "${positionals[1]}"`, 'unexpected_argument');
      }
      const start = optionalNonNegativeInt(values, 'start') ?? 0;
      const limit = optionalPositiveInt(values, 'limit') ?? DEFAULT_SERVICES_LIMIT;
      if (limit > MAX_SERVICES_LIMIT) {
        throw new CliError(
          `--limit cannot exceed ${MAX_SERVICES_LIMIT}, got ${limit}`,
          'invalid_option',
        );
      }
      return {
        command: 'services',
        args: { ...networkArgs(values), start, limit, json: values.json === true },
      };
    }
    case 'set-service-active': {
      ensureNoPositionals(positionals);
      const active = parseStrictBoolean(requireString(values, 'active'), 'active');
      return {
        command: 'set-service-active',
        args: {
          ...transactionArgs(values),
          service: requireString(values, 'service'),
          active,
          secret: requireString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'register-service': {
      ensureNoPositionals(positionals);
      const service = requireString(values, 'service');
      requireValidService(service);
      const price = optionalNonNegativeInt(values, 'price');
      if (price === undefined) {
        throw new CliError('--price is required', 'missing_option');
      }
      return {
        command: 'register-service',
        args: {
          ...transactionArgs(values),
          service,
          price,
          secret: requireString(values, 'secret'),
          json: values.json === true,
        },
      };
    }
    case 'doctor': {
      ensureNoPositionals(positionals);
      return {
        command: 'doctor',
        args: {
          ...networkArgs(values),
          json: values.json === true,
        },
      };
    }
    case 'completions': {
      const shell = positionals[0];
      if (shell === undefined) {
        throw new CliError(
          'completions requires a shell (supported: bash, zsh, fish)',
          'missing_option',
        );
      }
      if (positionals.length > 1) {
        throw new CliError(`unexpected argument "${positionals[1]}"`, 'unexpected_argument');
      }
      if (!isCompletionShell(shell)) {
        throw new CliError(
          `unsupported shell "${shell}" (supported: ${COMPLETION_SHELLS.join(', ')})`,
        );
      }
      return { command: 'completions', args: { shell } };
    }
    default: {
      const candidates = rawCommand.startsWith('-')
        ? knownOptionNames()
        : [...KNOWN_COMMANDS, ...knownOptionNames()];
      const suggestions = closestSuggestions(rawCommand, candidates);
      throw new CliError(
        `unknown command "${rawCommand}" (expected acquire, env, status, settle, revoke, release, sessions, services, set-service-active, register-service or completions)` +
          formatSuggestion(suggestions),
        'unknown_command',
      );
    }
  }
}

/** Maximum width (in columns) for wrapped help text. */
export const WRAP_WIDTH = 80;

/**
 * Pure wrapping helper with a configurable width.
 *
 * Splits `text` on whitespace (spaces and tabs) and rebuilds it into lines no
 * longer than `width` columns. Long tokens (e.g. long flag names) are never
 * split in the middle, so a single token longer than `width` may still emit an
 * overlong line rather than break a flag.
 */
export function wrapLines(text: string, width: number = WRAP_WIDTH): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/)) {
    if (word.length === 0) continue;
    const next = current ? `${current} ${word}` : word;
    if (next.length <= width) {
      current = next;
    } else {
      if (current !== '') lines.push(current);
      current = word;
    }
  }
  if (current !== '') lines.push(current);
  return lines;
}

/** Wraps each help line at `width` columns while preserving its indentation. */
function wrapHelpText(text: string, width: number = WRAP_WIDTH): string {
  return text
    .split('\n')
    .flatMap((line) => {
      if (line.length <= width) return [line];
      const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
      return wrapLines(line.slice(indent.length), width - indent.length).map(
        (part) => `${indent}${part}`,
      );
    })
    .join('\n');
}

export function renderHelp(): string {
  return wrapHelpText(`${CLI_NAME} ${CLI_VERSION} - Soroban lease manager for KeyLease gateways

Usage:
  ${CLI_NAME} acquire --service <id> --calls <count> --duration <secs>
    --secret <key> [--fee <stroops>] [--timeout <seconds>] [--wait-for-index]
    [--index-timeout <duration>]
  ${CLI_NAME} quote   (--service <id> --calls <count> | --all [--calls <count>])
  ${CLI_NAME} env     --service <id> [--file <path>] [--export] [--unset]
  ${CLI_NAME} status  --lease <id> | --token <session-token> [--check-chain]
    | --all
  ${CLI_NAME} decode-token <token> [--json]
  ${CLI_NAME} settle  --lease <id>[,<id>...] [--lease <id> ...] --secret <key>
    [--fee <stroops>] [--timeout <seconds>] [--yes]
  ${CLI_NAME} revoke  --lease <id>[,<id>...] [--lease <id> ...] --secret <key>
    [--fee <stroops>] [--timeout <seconds>] [--yes]
  ${CLI_NAME} use-call --lease <id> --count <n> --secret <gateway-key> [--json]
  ${CLI_NAME} release --lease <id> --secret <key> [--json]
  ${CLI_NAME} whoami  [--secret <key>] [--json]
  ${CLI_NAME} config  show [--json]
  ${CLI_NAME} config  init [--force]
  ${CLI_NAME} sessions [--prune] [--remove <id>[,<id>...]] [--json]
  ${CLI_NAME} export-sessions [--include-tokens] [--output <path>] [--json]
  ${CLI_NAME} import-sessions --file <path> [--replace] [--json]
  ${CLI_NAME} services [list] [--start <n>] [--limit <n>]
  ${CLI_NAME} set-service-active --service <id> --active true|false
    --secret <key>
  ${CLI_NAME} register-service --service <id> --price <amount> --secret <key>
  ${CLI_NAME} doctor  [--network <name>] [--rpc <url>] [--contract <id>]
    [--json]
  ${CLI_NAME} completions <shell>
  ${CLI_NAME} help | --version

Commands:
  acquire     Prepay keylease-core escrow and mint a session bearer token
  env         Write temporary session keys of an acquired lease into .env
  status      Inspect an on-chain lease, or verify a session token offline
  decode-token Decode a session token offline without verifying its signature
  settle      Settle an expired/exhausted lease: pay provider, refund consumer
  revoke      End a lease early and refund its unused calls
  use-call    Commit served calls on chain as the registered gateway
  release     Release an expired lease to claim the consumer refund
  whoami      Show resolved network, contract, consumer key and stored leases
  config      Show resolved configuration or write a starter .keyleaserc.json
  sessions    List locally stored leases or prune expired entries
  export-sessions Export non-expired sessions to a secure JSON file
  import-sessions Import and validate sessions from a JSON file
  services    List registered services and their price per call
  set-service-active Pause or resume a service as its provider
  register-service Register a service or change its price as its provider
  doctor      Check config, sessions, RPC reachability and contract existence
  completions Print a bash, zsh or fish completion script

Options:
  --service <id>              Service identifier (default: .keyleaserc.json);
                              --service, --secret, --rpc and --contract
                              reject empty values as missing
  --calls <count>             Number of API calls the lease authorises
  --duration <secs>           Lease lifetime in seconds
                              (min: ${MIN_DURATION_SECONDS},
                              max: ${MAX_DURATION_SECONDS} / 365 days)
  --secret <key>              Stellar secret seed (S...) of the consumer account
  --lease <id>                On-chain lease id (repeatable or comma-separated
                              for settle/revoke)
  --fee <stroops>             Transaction inclusion fee in stroops
                              (positive integer)
  --timeout <seconds>         Transaction envelope timeout (positive integer;
                              default: 60)
  --poll-interval <ms>        Transaction confirmation polling interval in
                              milliseconds
  --price <amount>            Price per call in token smallest units (for
                              "register-service")
  --wait-for-index            Wait until the acquired lease appears in
                              consumer leases index
  --index-timeout <duration>  Indexer wait timeout (e.g. 30s, 500ms;
                              default: 30s)
  --dry-run                   Quote --calls without signing or submitting
  --lease <id>                On-chain lease id (decimal u64)
  --token <token>             Session bearer token to verify offline
  --check-chain               Check the token's current lease over Soroban RPC
  --all                       Summarise stored unexpired leases (status) or
                              quote all services (quote)
  --file <path>               Target env file for "env" (default: .env) or
                              input JSON for "import-sessions"
  --output <path>             Destination for "export-sessions" (requires
                              0600 or narrower permissions)
  --include-tokens            Include unredacted session tokens for
                              "export-sessions"
  --replace                   Allow "import-sessions" to overwrite lease IDs
  --export                    Write session keys for "env"
  --unset                     Remove KeyLease session keys (for "env")
  --remove <id>               Remove sessions (repeatable or comma-separated)
  --network <name>            testnet | mainnet | local (default: testnet)
  --rpc <url>                 Soroban RPC endpoint override
  --contract <id>             keylease-core contract id override
  --prune                     Remove expired sessions (for "sessions")
  --json                      Machine-readable JSON output
  --quiet                     Suppress human-readable success output
                              (errors still go to stderr)
  --verbose                   Print debug diagnostics (network, RPC calls,
                              polling) to stderr
  -h, --help                  Show this help

Error reference:
  Contract error codes (Error(n)), their causes and fixes:
  https://github.com/KeyLease-Security/keylease-gateway/blob/main/docs/contract-errors.md

Configuration:
  .keyleaserc.json in the working directory may set network, rpc, contract and
  defaultService. Precedence: flag > KEYLEASE_* environment > file > default.
`);
}

export const consoleIo: CliIo = {
  out(line = ''): void {
    process.stdout.write(`${line}\n`);
  },
  err(line = ''): void {
    process.stderr.write(`${line}\n`);
  },
};

const META_COMMANDS = new Set(['help', '--help', '-h', 'version', '--version', '-V']);

/** Commands that must work even if a checked-in config file is broken. */
function isMetaInvocation(argv: string[]): boolean {
  const command = argv[0];
  return command === undefined || META_COMMANDS.has(command);
}

interface InvocationFlags extends NetworkArgs {
  service?: string | undefined;
}

/** The network/service flags explicitly passed to `invocation`, if any. */
function invocationFlags(invocation: Invocation): InvocationFlags {
  if (!('args' in invocation)) return {};
  const args = invocation.args as Partial<InvocationFlags>;
  return {
    network: args.network,
    rpc: args.rpc,
    contract: args.contract,
    service: 'service' in invocation.args ? args.service : undefined,
  };
}

/** Applies resolved network settings to commands that talk to Soroban RPC. */
function withResolvedNetwork(invocation: Invocation, resolved: ResolvedConfig): Invocation {
  // `doctor` resolves its own config so it can tell which settings were
  // explicitly configured (and therefore whether to run network checks).
  if (invocation.command === 'doctor' || invocation.command === 'config') return invocation;
  if (!('args' in invocation) || !('network' in invocation.args)) return invocation;
  return {
    ...invocation,
    args: {
      ...invocation.args,
      network: resolved.network,
      rpc: resolved.rpc,
      contract: resolved.contract,
    },
  } as Invocation;
}

/**
 * Detects whether --json flag is present in argv.
 * Used early to determine error rendering mode.
 */
function hasJsonFlag(argv: string[]): boolean {
  return argv.includes('--json');
}

/** Parses and dispatches a CLI invocation, returning a process exit code. */
export async function run(
  rawArgv: string[],
  baseIo: CliIo = consoleIo,
  deps: RunDeps = {},
): Promise<number> {
  // --verbose is global: accepted anywhere, even before the command name.
  const verbose = rawArgv.includes('--verbose');
  const argv = rawArgv.filter((arg) => arg !== '--verbose');
  // Debug lines go to stderr only, so stdout (including --json) is unchanged.
  const logger: Logger = verbose
    ? (deps.logger ?? createDebugLogger((line) => baseIo.err(line)))
    : noopLogger;
  const json = hasJsonFlag(argv);
  const quiet = argv.includes('--quiet');
  const io: CliIo = quiet && !json ? { out: () => undefined, err: (line) => baseIo.err(line) } : baseIo;

  let invocation: Invocation;
  const environment: Record<string, string | undefined> = deps.environment ?? process.env;
  const configFile: KeyleaseConfigFile | undefined = deps.config;
  try {
    if (isMetaInvocation(argv)) {
      invocation = parseArgv(argv);
    } else {
      // `doctor` reports config problems as failed checks instead of exiting
      // before it can print them, so it parses and resolves config itself.
      // Try a config-free parse first; commands that need a file default (for
      // example `env` without `--service`) fall through to the normal path.
      let standalone: Invocation | undefined;
      try {
        standalone = parseArgv(argv);
      } catch {
        // Not parseable without config defaults; use the normal path below.
      }
      if (standalone?.command === 'doctor') {
        invocation = standalone;
      } else {
        const env = deps.environment ?? process.env;
        const file = deps.config ?? (await loadConfigFile(deps.cwd ?? process.cwd()));
        const defaults = resolveConfig({ env, file });
        const parsed = parseArgv(argv, { defaultService: defaults.service });
        invocation = withResolvedNetwork(
          parsed,
          resolveConfig({ flags: invocationFlags(parsed), env, file }),
        );
      }
    }
  } catch (error) {
    if (error instanceof CliError) {
      renderError(error, io, json);
      return error.exitCode;
    }
    throw error;
  }

  const explicitFlags = invocationFlags(invocation);
  logger.debug(`command=${invocation.command}`);
  if ('args' in invocation && 'network' in invocation.args) {
    const { network, rpc, contract } = invocation.args;
    logger.debug(
      `config: network=${network ?? 'testnet'} rpc=${rpc === undefined ? '<network default>' : redactUrl(rpc)} contract=${contract ?? '<unset>'}`,
    );
  }
  const started = performance.now();

  try {
    switch (invocation.command) {
      case 'help':
        io.out(renderHelp());
        return 0;
      case 'version':
        io.out(`${CLI_NAME} ${CLI_VERSION}`);
        return 0;
      case 'acquire':
        return await acquireCommand(invocation.args, io, { logger, ...deps.acquire });
      case 'quote':
        return await quoteCommand(invocation.args, io, { logger, ...deps.quote });
      case 'env':
        return await envCommand(invocation.args, io, deps.env);
      case 'status':
        return await statusCommand(invocation.args, io, { logger, ...deps.status });
      case 'decode-token':
        return await decodeCommand(invocation.args, io);
      case 'settle':
        return await settleCommand(invocation.args, io, { logger, ...deps.settle });
      case 'revoke':
        return await revokeCommand(invocation.args, io, { logger, ...deps.revoke });
      case 'use-call':
        return await useCallCommand(invocation.args, io, deps['use-call']);
      case 'release':
        return await releaseCommand(
          invocation.args,
          io,
          deps.release as Parameters<typeof releaseCommand>[2],
        );
      case 'whoami':
        return await whoamiCommand(invocation.args, io, deps.whoami);
      case 'config':
        return await configCommand(invocation.args, io, {
          ...deps.configCommand,
          environment,
          file: configFile,
          flags: explicitFlags,
          cwd: deps.cwd,
        });
      case 'sessions':
        return await sessionsCommand(invocation.args, io, deps.sessions);
      case 'export-sessions':
        return await exportSessionsCommand(invocation.args, io, deps['export-sessions']);
      case 'import-sessions':
        return await importSessionsCommand(invocation.args, io, deps['import-sessions']);
      case 'services':
        return await servicesCommand(invocation.args, io, { logger, ...deps.services });
      case 'set-service-active':
        return await setServiceActiveCommand(invocation.args, io, {
          logger,
          ...(deps['set-service-active'] ?? deps.setServiceActive),
        });
      case 'register-service':
        return await registerServiceCommand(invocation.args, io, {
          logger,
          ...deps['register-service'],
        });
      case 'doctor':
        return await doctorCommand(invocation.args, io, {
          cwd: deps.cwd,
          env: deps.environment,
          config: deps.config,
          ...deps.doctor,
        });
      case 'completions':
        return await completionsCommand(invocation.args, io);
    }
  } catch (error) {
    if (error instanceof CliError) {
      renderError(error, io, json);
      return error.exitCode;
    }
    if (error instanceof TransactionInterruptedError) {
      io.err(
        `Transaction ${error.hash} was interrupted; check an explorer for its status`,
      );
      return 130;
    }
    renderError(error, io, json);
    return 1;
  } finally {
    logger.debug(`${invocation.command} finished in ${elapsedMs(started)}ms`);
  }
}

const entryPoint = process.argv[1];
if (entryPoint !== undefined && import.meta.url === pathToFileURL(entryPoint).href) {
  process.once('SIGINT', () => {
    process.exit(130);
  });
  void run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
