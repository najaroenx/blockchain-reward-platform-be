/** Unknown email, wrong password, or a disabled account — all answer identically. */
export class InvalidCredentialsException extends Error {
  constructor() {
    super('อีเมลหรือรหัสผ่านไม่ถูกต้อง');
  }
}

export class AccountLockedException extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('ลองใหม่อีกครั้งใน 15 นาที');
  }
}

export class LoginRateLimitedException extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('ส่งคำขอถี่เกินกำหนด');
  }
}

export class AuthUnavailableException extends Error {
  constructor(readonly cause: unknown) {
    super('ไม่สามารถเข้าสู่ระบบได้ชั่วคราว');
  }
}

export class RefreshTokenInvalidException extends Error {
  constructor() {
    super('ไม่พบ token นี้');
  }
}

export class RefreshTokenExpiredException extends Error {
  constructor() {
    super('เกิน 30 วัน');
  }
}

export class RefreshTokenRevokedException extends Error {
  constructor() {
    super('ถูกเพิกถอนแล้ว');
  }
}

/** The access token is missing, malformed, expired, or signed by an unknown key. */
export class TokenVerificationErrorException extends Error {}

/** A refresh token was presented twice. The whole family has been revoked. */
export class SessionCompromisedException extends Error {
  constructor(
    public readonly familyId: string,
    public readonly revokedCount: number,
  ) {
    super('session นี้ถูกยกเลิกเพื่อความปลอดภัย กรุณาเข้าสู่ระบบใหม่');
  }
}

export class RoleForbiddenException extends Error {
  constructor() {
    super('This role cannot perform the requested action.');
  }
}

export class InvalidAdminSessionException extends Error {
  constructor() {
    super('A current administrator session is required.');
  }
}

export class EmailTakenException extends Error {
  constructor() {
    super('อีเมลนี้ถูกใช้สมัครไปแล้ว');
  }
}

export class MerchantRequiredException extends Error {
  constructor(message = 'ต้องสร้างร้านค้าก่อนใช้งานคำสั่งนี้') {
    super(message);
  }
}
