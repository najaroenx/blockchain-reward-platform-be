import { ActorKind } from '../../common/domain/enums';
import {
  InvalidIdempotencyKeyException,
  MissingIdempotencyKeyException,
} from '../../idempotency/idempotency.exceptions';
import { DelistListingUseCase } from './delist-listing.use-case';
import { ForbiddenSellerException } from './exceptions/create-listing.exceptions';
import { ListingNotFoundException } from './exceptions/listing-not-found.exception';
import {
  DelistListingWrite,
  ListingDelistPort,
} from './ports/listing-delist.port';

describe('DelistListingUseCase', () => {
  let captured: DelistListingWrite | undefined;
  let port: ListingDelistPort;
  let useCase: DelistListingUseCase;

  beforeEach(() => {
    captured = undefined;
    port = {
      delist: jest.fn(async (input) => {
        captured = input;
        return {
          replay: false,
          responseStatus: input.responseStatus,
          responseBody: input.responseBody,
        };
      }),
    };
    useCase = new DelistListingUseCase(port);
  });

  it('admits a merchant delist with single stepCount=1 and merchant actor_scope', async () => {
    const result = await useCase.execute({
      idempotencyKey: 'delist-key-123456',
      subject: {
        kind: ActorKind.MERCHANT_ADMIN,
        id: 'adm_1',
        merchantId: 'mch_1',
      },
      sessionId: 'ses_1',
      listingId: 'lst_101',
    });

    expect(result.httpStatus).toBe(202);
    expect(result.body).toEqual({
      listingId: 'lst_101',
      status: 'ACTIVE',
      operationId: expect.stringMatching(/^op_/),
      stepCount: 1,
    });
    expect(captured?.actorScope).toBe('merchant:mch_1');
    expect(captured?.scope).toBe('merchant:mch_1:DELETE:/api/v1/listings');
  });

  it('admits a customer delist and a platform admin delist with distinct actor scopes', async () => {
    await useCase.execute({
      idempotencyKey: 'delist-cus-123456',
      subject: { kind: ActorKind.CUSTOMER, id: 'cus_9' },
      sessionId: 'ses_cus',
      listingId: 'lst_202',
    });
    expect(captured?.actorScope).toBe('customer:cus_9');
    expect(captured?.scope).toBe('customer:cus_9:DELETE:/api/v1/listings');

    await useCase.execute({
      idempotencyKey: 'delist-adm-123456',
      subject: { kind: ActorKind.PLATFORM_ADMIN, id: 'plat_7' },
      sessionId: 'ses_plat',
      listingId: 'lst_202',
    });
    expect(captured?.actorScope).toBe('admin:plat_7');
    expect(captured?.scope).toBe('admin:plat_7:DELETE:/api/v1/listings');
  });

  it('returns the stored response body and operationId on idempotent replay', async () => {
    port.delist = jest.fn(async () => ({
      replay: true,
      responseStatus: 202,
      responseBody: {
        listingId: 'lst_101',
        status: 'ACTIVE',
        operationId: 'op_replayed_1',
        stepCount: 1,
      },
    }));
    useCase = new DelistListingUseCase(port);

    const replay = await useCase.execute({
      idempotencyKey: 'delist-key-123456',
      subject: {
        kind: ActorKind.MERCHANT_ADMIN,
        id: 'adm_1',
        merchantId: 'mch_1',
      },
      sessionId: 'ses_1',
      listingId: 'lst_101',
    });

    expect(replay.operationId).toBe('op_replayed_1');
    expect(replay.body.operationId).toBe('op_replayed_1');
  });

  it('rejects missing or short Idempotency-Key, blank listingId, and merchant admin without merchantId before DB call', async () => {
    await expect(
      useCase.execute({
        idempotencyKey: undefined,
        subject: {
          kind: ActorKind.MERCHANT_ADMIN,
          id: 'adm_1',
          merchantId: 'mch_1',
        },
        sessionId: 'ses_1',
        listingId: 'lst_1',
      }),
    ).rejects.toBeInstanceOf(MissingIdempotencyKeyException);

    await expect(
      useCase.execute({
        idempotencyKey: 'short',
        subject: {
          kind: ActorKind.MERCHANT_ADMIN,
          id: 'adm_1',
          merchantId: 'mch_1',
        },
        sessionId: 'ses_1',
        listingId: 'lst_1',
      }),
    ).rejects.toBeInstanceOf(InvalidIdempotencyKeyException);

    await expect(
      useCase.execute({
        idempotencyKey: 'valid-key-1234',
        subject: {
          kind: ActorKind.MERCHANT_ADMIN,
          id: 'adm_1',
          merchantId: 'mch_1',
        },
        sessionId: 'ses_1',
        listingId: '   ',
      }),
    ).rejects.toBeInstanceOf(ListingNotFoundException);

    await expect(
      useCase.execute({
        idempotencyKey: 'valid-key-1234',
        subject: {
          kind: ActorKind.MERCHANT_ADMIN,
          id: 'adm_1',
          merchantId: null,
        },
        sessionId: 'ses_1',
        listingId: 'lst_1',
      }),
    ).rejects.toBeInstanceOf(ForbiddenSellerException);

    expect(port.delist).not.toHaveBeenCalled();
  });
});
