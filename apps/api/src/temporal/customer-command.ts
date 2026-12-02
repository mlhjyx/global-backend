/** Shared by Temporal workflows, the outbox relay and Activity inputs. */
export const CUSTOMER_COMMAND_VERSION = 4 as const;

export type CustomerCommand = Readonly<{
  executionContractVersion: typeof CUSTOMER_COMMAND_VERSION;
  commandId: string;
}>;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isCommandUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

export function isCustomerCommand<T extends Partial<CustomerCommand>>(value: T): value is T & CustomerCommand {
  return value.executionContractVersion === CUSTOMER_COMMAND_VERSION && isCommandUuid(value.commandId);
}

/** Only the v4 reference is passed across activities. Physical identity is read from the database. */
export function decodeCustomerCommand(input: Partial<CustomerCommand>): CustomerCommand | undefined {
  if (!isCustomerCommand(input)) return undefined;
  return { executionContractVersion: input.executionContractVersion, commandId: input.commandId };
}
