export class MissingIdempotencyKeyException extends Error {}

export class AccountDisabledException extends Error {
  constructor() {
    super('บัญชีผู้ดูแลถูกระงับการใช้งาน');
  }
}

export class MerchantAlreadyBoundException extends Error {
  constructor() {
    super('This administrator already belongs to a merchant.');
  }
}

export class MerchantNotFoundException extends Error {}

export class InvalidMerchantSignupException extends Error {
  constructor() {
    super('Invalid merchant registration.');
  }
}

export class MerchantWalletUnavailableException extends Error {
  constructor(readonly cause?: unknown) {
    super('Wallet reservation is unavailable.');
  }
}

export class MerchantSignupUnavailableException extends Error {
  constructor(readonly cause?: unknown) {
    super('Merchant registration is unavailable.');
  }
}
