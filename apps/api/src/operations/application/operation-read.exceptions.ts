export class OperationNotFound extends Error {
  constructor() {
    super('Operation was not found.');
  }
}

export class OperationSessionInvalid extends Error {
  constructor() {
    super('A live session is required.');
  }
}

export class OperationHistoryUnavailable extends Error {
  constructor(readonly cause?: unknown) {
    super('Operation history is unavailable.');
  }
}
