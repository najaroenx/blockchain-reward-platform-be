import type { PostgresConnectionOptions } from 'typeorm/driver/postgres/PostgresConnectionOptions';
import { allEntities } from './all-entities';

export function postgresDataSourceOptions(
  url: string,
): PostgresConnectionOptions {
  return {
    type: 'postgres',
    url,
    entities: allEntities,
    migrations: [__dirname + '/migrations/*{.ts,.js}'],
    migrationsTableName: 'typeorm_migrations',
  };
}
