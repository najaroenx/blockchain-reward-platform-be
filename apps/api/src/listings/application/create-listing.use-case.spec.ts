import { MerchantRequiredException } from '../../auth/application/exceptions/auth.exceptions';
import { CreateListingUseCase } from './create-listing.use-case';
import { CreateListingCommand } from './dto/create-listing-command.dto';
import {
  ForbiddenSellerException,
  InvalidIdempotencyKeyException,
  InvalidListingCouponTypeException,
  InvalidListingPriceException,
  InvalidListingQuantityException,
  InvalidPaymentPointTypeException,
  MissingIdempotencyKeyException,
} from './exceptions/create-listing.exceptions';
import {
  CreateListingResult,
  CreateListingWrite,
  ListingCreatePort,
} from './ports/listing-create.port';

class FakeListingCreateRepository implements ListingCreatePort {
  lastWrite: CreateListingWrite | undefined;
  nextResult: CreateListingResult | undefined;
  calls = 0;

  async create(input: CreateListingWrite): Promise<CreateListingResult> {
    this.calls += 1;
    this.lastWrite = input;
    return (
      this.nextResult ?? {
        replay: false,
        responseStatus: input.responseStatus,
        responseBody: input.responseBody,
      }
    );
  }
}

function command(
  overrides: Partial<CreateListingCommand> = {},
): CreateListingCommand {
  return {
    idempotencyKey: '11111111-2222-3333-4444-555555555555',
    subject: {
      kind: 'MERCHANT_ADMIN',
      id: 'adm_1',
      merchantId: 'mch_seller',
    },
    sessionId: 'ses_1',
    couponTypeId: 'ct_1',
    unitPrice: '80000000000000000000',
    quantity: 3,
    ...overrides,
  };
}

describe('CreateListingUseCase', () => {
  it('rejects missing or invalid Idempotency-Key before touching the repository', async () => {
    const repo = new FakeListingCreateRepository();
    const useCase = new CreateListingUseCase(repo);

    await expect(
      useCase.execute(command({ idempotencyKey: undefined })),
    ).rejects.toBeInstanceOf(MissingIdempotencyKeyException);
    await expect(
      useCase.execute(command({ idempotencyKey: 'short' })),
    ).rejects.toBeInstanceOf(InvalidIdempotencyKeyException);
    expect(repo.calls).toBe(0);
  });

  it('rejects unsupported actor kinds such as PLATFORM_ADMIN', async () => {
    const repo = new FakeListingCreateRepository();
    const useCase = new CreateListingUseCase(repo);

    await expect(
      useCase.execute(
        command({
          subject: { kind: 'PLATFORM_ADMIN', id: 'plat_1', merchantId: null },
        }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenSellerException);
    await expect(
      useCase.execute(
        command({
          subject: { kind: 'MERCHANT_ADMIN', id: 'adm_1', merchantId: null },
        }),
      ),
    ).rejects.toBeInstanceOf(MerchantRequiredException);
    expect(repo.calls).toBe(0);
  });

  it('validates couponTypeId, unitPrice, quantity range, and blank pointTypeId', async () => {
    const repo = new FakeListingCreateRepository();
    const useCase = new CreateListingUseCase(repo);

    await expect(
      useCase.execute(command({ couponTypeId: '  ' })),
    ).rejects.toBeInstanceOf(InvalidListingCouponTypeException);
    await expect(
      useCase.execute(command({ unitPrice: '0' })),
    ).rejects.toBeInstanceOf(InvalidListingPriceException);
    await expect(
      useCase.execute(command({ unitPrice: '-10' })),
    ).rejects.toBeInstanceOf(InvalidListingPriceException);
    await expect(
      useCase.execute(command({ quantity: 0 })),
    ).rejects.toBeInstanceOf(InvalidListingQuantityException);
    await expect(
      useCase.execute(command({ quantity: 501 })),
    ).rejects.toBeInstanceOf(InvalidListingQuantityException);
    await expect(
      useCase.execute(command({ pointTypeId: '   ' })),
    ).rejects.toBeInstanceOf(InvalidPaymentPointTypeException);
    expect(repo.calls).toBe(0);
  });

  it('creates a THB listing for a Seller when pointTypeId is omitted (stepCount = 2)', async () => {
    const repo = new FakeListingCreateRepository();
    const useCase = new CreateListingUseCase(repo);

    const outcome = await useCase.execute(command());

    expect(outcome.httpStatus).toBe(202);
    expect(outcome.body).toMatchObject({
      couponTypeId: 'ct_1',
      unitPrice: '80000000000000000000',
      quantity: 3,
      totalPrice: '240000000000000000000',
      paymentKind: 'THB',
      pointTypeId: null,
      status: 'PENDING',
      stepCount: 2,
    });
    expect(repo.lastWrite?.scope).toBe('merchant:mch_seller');
    expect(repo.lastWrite?.listing.listingId.startsWith('lst_')).toBe(true);
    expect(repo.lastWrite?.operationId.startsWith('op_')).toBe(true);
    expect(repo.lastWrite?.outboxId.startsWith('obx_')).toBe(true);
  });

  it('creates a POINT listing for a Marketer when pointTypeId is provided and distinguishes its fingerprint from THB', async () => {
    const repo = new FakeListingCreateRepository();
    const useCase = new CreateListingUseCase(repo);

    await useCase.execute(command());
    const thbFingerprint = repo.lastWrite?.fingerprint;

    const pointOutcome = await useCase.execute(
      command({ pointTypeId: 'pt_sukjai' }),
    );
    const pointFingerprint = repo.lastWrite?.fingerprint;

    expect(pointOutcome.body).toMatchObject({
      paymentKind: 'POINT',
      pointTypeId: 'pt_sukjai',
      stepCount: 2,
    });
    expect(pointFingerprint).not.toBe(thbFingerprint);
  });

  it('supports CUSTOMER resellers and returns stored operationId on replay', async () => {
    const repo = new FakeListingCreateRepository();
    repo.nextResult = {
      replay: true,
      responseStatus: 202,
      responseBody: {
        listingId: 'lst_saved',
        operationId: 'op_saved',
        status: 'PENDING',
      },
    };
    const useCase = new CreateListingUseCase(repo);

    const outcome = await useCase.execute(
      command({
        subject: { kind: 'CUSTOMER', id: 'cus_99', merchantId: null },
      }),
    );

    expect(repo.lastWrite?.scope).toBe('customer:cus_99');
    expect(outcome.operationId).toBe('op_saved');
    expect(outcome.body).toEqual({
      listingId: 'lst_saved',
      operationId: 'op_saved',
      status: 'PENDING',
    });
  });
});
