/**
 * Provider-side service management commands for `keylease-core`.
 */
import type { Keypair } from '@stellar/stellar-sdk';
import {
  ContractCallError,
  SorobanClient,
  type RegisterServiceResult,
  type ServiceState,
} from '../client/soroban.js';
import { CliError } from '../errors.js';
import type { CliIo } from '../index.js';
import type { Logger } from '../logger.js';
import { parseConsumerSecret, type TransactionArgs } from './lease.js';

export interface SetServiceActiveArgs extends TransactionArgs {
  service: string;
  active: boolean;
  secret: string;
  json: boolean;
}

export interface SetServiceActiveDeps {
  createClient?: (args: SetServiceActiveArgs) => Pick<SorobanClient, 'setServiceActive'>;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

export interface RegisterServiceArgs extends TransactionArgs {
  service: string;
  /** Price per call in token smallest units. */
  price: number;
  secret: string;
  json: boolean;
}

export interface RegisterServiceDeps {
  createClient?: (args: RegisterServiceArgs) => Pick<SorobanClient, 'registerServiceWithTxHash'>;
  /** `--verbose` diagnostics for the default Soroban client. */
  logger?: Logger;
}

function defaultClient(
  args: SetServiceActiveArgs,
  logger?: Logger,
): Pick<SorobanClient, 'setServiceActive'> {
  return SorobanClient.fromEnv(
    {
      KEYLEASE_NETWORK: args.network,
      KEYLEASE_RPC_URL: args.rpc,
      KEYLEASE_CONTRACT_ID: args.contract,
    },
    undefined,
    {
      fee: args.fee,
      timeout: args.timeout,
      txPollIntervalMs: args.pollIntervalMs,
      logger,
    },
  );
}

function defaultRegisterClient(
  args: RegisterServiceArgs,
  logger?: Logger,
): Pick<SorobanClient, 'registerServiceWithTxHash'> {
  return SorobanClient.fromEnv(
    {
      KEYLEASE_NETWORK: args.network,
      KEYLEASE_RPC_URL: args.rpc,
      KEYLEASE_CONTRACT_ID: args.contract,
    },
    undefined,
    {
      fee: args.fee,
      timeout: args.timeout,
      txPollIntervalMs: args.pollIntervalMs,
      logger,
    },
  );
}

/**
 * Turns a failed provider-authenticated call into operator guidance. Only the
 * provider that registered a service may change or re-register it.
 */
export function describeProviderAuthError(error: unknown, service: string): string | null {
  if (error instanceof ContractCallError && error.code === 14) {
    return `the signer is not the provider of service "${service}" (Unauthorized); pass the provider account's --secret`;
  }
  const message = error instanceof Error ? error.message : String(error);
  const detail = error instanceof ContractCallError ? error.detail : '';
  if (
    /unauthori[sz]ed|require_auth|not authorized|auth(?:entication)?[ _-]?fail/i.test(
      `${message} ${detail}`,
    )
  ) {
    return `the signer is not the provider of service "${service}"; pass the provider account's --secret`;
  }
  return null;
}

/** Backwards-compatible alias for the `set-service-active` guidance helper. */
export const describeSetServiceActiveError = describeProviderAuthError;

function renderServiceState(state: ServiceState, io: CliIo, json: boolean): void {
  if (json) {
    io.out(
      JSON.stringify(
        {
          service: state.service,
          provider: state.provider,
          active: state.active,
          price_per_call: state.pricePerCall,
          ...(state.leaseCount === undefined ? {} : { lease_count: state.leaseCount }),
        },
        null,
        2,
      ),
    );
    return;
  }

  io.out(
    `Service "${state.service}" is now ${state.active ? 'active' : 'inactive (paused)'}`,
  );
  io.out(`  provider   : ${state.provider}`);
  io.out(`  price/call : ${state.pricePerCall}`);
  if (state.leaseCount !== undefined) io.out(`  leases     : ${state.leaseCount}`);
}

/**
 * `keylease set-service-active --service <id> --active true|false --secret <provider-seed>`
 *
 * Calls `set_service_active` on `keylease-core`. The provider account that
 * registered the service must sign the transaction.
 */
export async function setServiceActiveCommand(
  args: SetServiceActiveArgs,
  io: CliIo,
  deps: SetServiceActiveDeps = {},
): Promise<number> {
  const provider: Keypair = parseConsumerSecret(args.secret);
  const client = deps.createClient
    ? deps.createClient(args)
    : defaultClient(args, deps.logger);

  let state: ServiceState;
  try {
    state = await client.setServiceActive(provider, args.service, args.active);
  } catch (error) {
    if (error instanceof ContractCallError && error.code === 3) {
      throw new CliError(
        `service "${args.service}" is not registered on chain`,
        'service_not_found',
        1,
      );
    }
    const guidance = describeSetServiceActiveError(error, args.service);
    if (guidance !== null) throw new CliError(guidance, 'auth_failure', 1);
    throw error;
  }

  renderServiceState(state, io, args.json);
  return 0;
}

function renderRegisteredService(
  result: RegisterServiceResult,
  io: CliIo,
  json: boolean,
): void {
  const { service, txHash } = result;
  if (json) {
    io.out(
      JSON.stringify(
        {
          tx_hash: txHash,
          service: {
            service: service.service,
            provider: service.provider,
            active: service.active,
            price_per_call: service.pricePerCall,
            ...(service.leaseCount === undefined ? {} : { lease_count: service.leaseCount }),
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  io.out(`Registered service "${service.service}"`);
  io.out(`  provider   : ${service.provider}`);
  io.out(`  price/call : ${service.pricePerCall}`);
  io.out(`  active     : ${service.active ? 'yes' : 'no'}`);
  if (service.leaseCount !== undefined) io.out(`  leases     : ${service.leaseCount}`);
  io.out(`  tx hash    : ${txHash}`);
}

/**
 * `keylease register-service --service <id> --price <amount> --secret <provider-seed>`
 *
 * Calls `register_service` on `keylease-core`. `--price` is denominated in
 * token smallest units and must be a positive integer; the contract rejects
 * zero and prices above its documented maximum.
 */
export async function registerServiceCommand(
  args: RegisterServiceArgs,
  io: CliIo,
  deps: RegisterServiceDeps = {},
): Promise<number> {
  if (!Number.isSafeInteger(args.price) || args.price < 0) {
    throw new CliError(
      `--price must be a non-negative integer in token smallest units, got ${args.price}`,
      'invalid_price',
    );
  }
  if (args.price === 0) {
    throw new CliError('--price must be greater than 0 in token smallest units', 'invalid_price');
  }

  const provider: Keypair = parseConsumerSecret(args.secret);
  const client = deps.createClient
    ? deps.createClient(args)
    : defaultRegisterClient(args, deps.logger);

  let result: RegisterServiceResult;
  try {
    result = await client.registerServiceWithTxHash(provider, args.service, args.price);
  } catch (error) {
    if (error instanceof ContractCallError && error.code === 12) {
      throw new CliError(
        '--price must be greater than 0 and within the contract price limit',
        'invalid_price',
      );
    }
    if (error instanceof ContractCallError && error.code === 17) {
      throw new CliError(`invalid service id "${args.service}"`, 'invalid_option');
    }
    const guidance = describeProviderAuthError(error, args.service);
    if (guidance !== null) throw new CliError(guidance, 'auth_failure', 1);
    throw error;
  }

  renderRegisteredService(result, io, args.json);
  return 0;
}
