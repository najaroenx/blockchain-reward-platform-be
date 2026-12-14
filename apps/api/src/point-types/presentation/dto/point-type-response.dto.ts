/** Shape only, from the FEAT-04 dev pack's `PointTypeChain`/`PointType` schemas. */
export class PointTypeChainDto {
  contractAddress: string;
  genesisAt: string;
  epochSeconds: number;
  validityEpochs: number;
}

export class PointTypeResponseDto {
  pointTypeId: string;
  name: string;
  symbol: string;
  decimals: number;
  status: string;
  createdAt: string;
  chain: PointTypeChainDto | null;
}
