import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  OperationKind,
  OperationStatus,
  operationKinds,
  operationStatuses,
} from '../../domain/operation-history';

export class ListOperationsQueryDto {
  @ApiPropertyOptional({ enum: operationStatuses })
  @IsOptional()
  @IsIn(operationStatuses)
  status?: OperationStatus;

  @ApiPropertyOptional({ enum: operationKinds })
  @IsOptional()
  @IsIn(operationKinds)
  kind?: OperationKind;

  @ApiPropertyOptional({ maxLength: 256 })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  cursor?: string;

  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;
}
