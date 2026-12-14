import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { CreatePointTypeAcceptedResponseDto } from './dto/create-point-type-accepted-response.dto';
import { CreatePointTypeRequestDto } from './dto/create-point-type-request.dto';
import { ListPointTypesResponseDto } from './dto/list-point-types-response.dto';
import { PointTypeResponseDto } from './dto/point-type-response.dto';

/**
 * Route names/shapes only, from the FEAT-04 (Create Point Type) dev pack
 * — mocked responses, no application/domain/infrastructure wiring yet.
 * Contract verification against `factory.createPointToken` (the dev
 * pack's stated single on-chain step) is deferred to when this is
 * actually implemented, not this scaffolding pass.
 */
@Controller('api/v1/point-types')
export class PointTypesController {
  @Post()
  @HttpCode(202)
  createPointType(
    @Body() body: CreatePointTypeRequestDto,
  ): CreatePointTypeAcceptedResponseDto {
    const mock = new CreatePointTypeAcceptedResponseDto();
    mock.pointTypeId = 'pt_19bd';
    mock.name = body.name;
    mock.symbol = body.symbol;
    mock.decimals = body.decimals;
    mock.status = 'REQUESTED';
    mock.operationId = 'op_8f2a41';
    return mock;
  }

  @Get()
  listPointTypes(): ListPointTypesResponseDto {
    const mock = new ListPointTypesResponseDto();
    mock.pointTypes = [
      {
        pointTypeId: 'pt_19bd',
        name: 'แต้มสะสมสุขใจ',
        symbol: 'SUKJAI',
        decimals: 18,
        status: 'LIVE',
        createdAt: new Date().toISOString(),
        chain: {
          contractAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          genesisAt: new Date().toISOString(),
          epochSeconds: 2592000,
          validityEpochs: 4,
        },
      },
    ];
    return mock;
  }

  @Get(':pointTypeId')
  getPointType(
    @Param('pointTypeId') pointTypeId: string,
  ): PointTypeResponseDto {
    const mock = new PointTypeResponseDto();
    mock.pointTypeId = pointTypeId;
    mock.name = 'แต้มสะสมสุขใจ';
    mock.symbol = 'SUKJAI';
    mock.decimals = 18;
    mock.status = 'REQUESTED';
    mock.createdAt = new Date().toISOString();
    mock.chain = null;
    return mock;
  }
}
