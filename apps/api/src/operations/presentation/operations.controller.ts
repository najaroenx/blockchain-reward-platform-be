import { createHash } from 'node:crypto';
import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Headers,
  HttpStatus,
  Param,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../../auth/presentation/guards/bearer-auth.guard';
import { OperationHistoryUseCase } from '../application/operation-history.use-case';
import { OperationNotFound } from '../application/operation-read.exceptions';
import {
  OperationCursor,
  OperationViewer,
} from '../application/ports/operation-reader.port';
import { OperationStatus } from '../domain/operation-history';
import { ListOperationsQueryDto } from './dto/list-operations-query.dto';
import { ListOperationsResponseDto } from './dto/operation-summary-response.dto';
import { OperationResponseDto } from './dto/operation-response.dto';
import { OperationsReadGuard } from './operations-read.guard';

const operationIdPattern = /^[A-Za-z0-9_-]{1,128}$/;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const retryAfter: Partial<Record<OperationStatus, number>> = {
  PENDING: 2,
  SUBMITTED: 5,
  CONFIRMED: 15,
  ORPHANED: 10,
  MANUAL_REVIEW: 300,
};

function decodeCursor(
  encoded: string | undefined,
): OperationCursor | undefined {
  if (encoded === undefined) return;

  try {
    const decoded = Buffer.from(encoded, 'base64url');
    if (decoded.toString('base64url') !== encoded) throw new Error();
    const value: unknown = JSON.parse(decoded.toString('utf8'));
    if (!Array.isArray(value) || value.length !== 2) throw new Error();
    const [createdAt, operationId] = value;
    if (
      typeof createdAt !== 'string' ||
      !utcTimestamp.test(createdAt) ||
      createdAt.startsWith('0000') ||
      typeof operationId !== 'string' ||
      !operationIdPattern.test(operationId)
    ) {
      throw new Error();
    }
    const milliseconds = createdAt.slice(0, 23) + 'Z';
    if (new Date(milliseconds).toISOString() !== milliseconds)
      throw new Error();

    return { createdAt, operationId };
  } catch {
    throw new BadRequestException({
      code: 'INVALID_CURSOR',
      message: 'Invalid operation cursor.',
    });
  }
}

function encodeCursor(cursor: OperationCursor): string {
  return Buffer.from(
    JSON.stringify([cursor.createdAt, cursor.operationId]),
  ).toString('base64url');
}

function toViewer(context: VerifiedToken): OperationViewer {
  return {
    subjectKind: context.subject.kind,
    subjectId: context.subject.id,
    sessionId: context.sessionId,
  };
}

@ApiTags('Operations')
@ApiBearerAuth()
@ApiUnauthorizedResponse({
  description: 'A valid access token and live session are required.',
})
@ApiServiceUnavailableResponse({
  description: 'Operation history is disabled or currently unavailable.',
})
@UseGuards(OperationsReadGuard, BearerAuthGuard)
@Controller(['v1/operations', 'api/v1/operations'])
export class OperationsController {
  constructor(private readonly history: OperationHistoryUseCase) {}

  @Get(':operationId')
  @Header('Cache-Control', 'private, no-cache')
  @Header('Vary', 'Authorization')
  @ApiOkResponse({
    type: OperationResponseDto,
    headers: {
      ETag: { schema: { type: 'string' } },
      'Retry-After': { schema: { type: 'integer' } },
    },
  })
  @ApiResponse({
    status: 304,
    description: 'The visible operation has not changed.',
  })
  @ApiNotFoundResponse({ description: 'Operation was not found.' })
  async getOperation(
    @CurrentAuthContext() context: VerifiedToken,
    @Param('operationId') operationId: string,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OperationResponseDto | undefined> {
    if (!operationIdPattern.test(operationId)) throw new OperationNotFound();
    const detail = await this.history.detail(toViewer(context), operationId);

    // A multi-step operation can expose new step state without advancing eventSeq.
    const digest = createHash('sha256')
      .update(JSON.stringify(detail))
      .digest('base64url');
    const etag = `"${detail.operationId}-${detail.eventSeq}-${digest}"`;
    response.setHeader('ETag', etag);
    const wait = retryAfter[detail.status];
    if (wait !== undefined) response.setHeader('Retry-After', wait);

    if (
      ifNoneMatch?.split(',').some((part) => {
        const tag = part.trim().replace(/^W\//, '');
        return tag === '*' || tag === etag;
      })
    ) {
      response.status(HttpStatus.NOT_MODIFIED);
      return;
    }

    return detail;
  }

  @Get()
  @Header('Cache-Control', 'private, no-cache')
  @Header('Vary', 'Authorization')
  @ApiOkResponse({ type: ListOperationsResponseDto })
  async listOperations(
    @CurrentAuthContext() context: VerifiedToken,
    @Query() query: ListOperationsQueryDto,
  ): Promise<ListOperationsResponseDto> {
    const { items, nextCursor } = await this.history.list(toViewer(context), {
      status: query.status,
      kind: query.kind,
      limit: query.limit,
      cursor: decodeCursor(query.cursor),
    });
    return { items, nextCursor: nextCursor ? encodeCursor(nextCursor) : null };
  }
}
