import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity({ name: 'marketplace_projection_checkpoint' })
export class MarketplaceProjectionCheckpointEntity {
  @PrimaryColumn({ name: 'chain_id', type: 'bigint' })
  chainId: string;

  @PrimaryColumn({ name: 'marketplace_address', type: 'varchar', length: 42 })
  marketplaceAddress: string;

  @Column({ name: 'indexed_block', type: 'bigint' })
  indexedBlock: string;
}
