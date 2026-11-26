export interface RegisteredException {
  status: number;
  code: string;
}

type ExceptionCtor = new (...args: never[]) => Error;

const registry = new Map<ExceptionCtor, RegisteredException>();

export function registerException(
  ctor: ExceptionCtor,
  status: number,
  code: string,
): void {
  registry.set(ctor, { status, code });
}

export function lookupException(error: Error): RegisteredException | undefined {
  return registry.get(error.constructor as ExceptionCtor);
}
