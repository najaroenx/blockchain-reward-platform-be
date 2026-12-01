import { PointTypeResponseDto } from './point-type-response.dto';

/** Shape only, from the FEAT-04 dev pack's `listPointTypes` 200 schema. */
export class ListPointTypesResponseDto {
  pointTypes: PointTypeResponseDto[];
}
