import 'dotenv/config';
import { DataSource, DataSourceOptions } from 'typeorm';
import { allEntities } from './all-entities';

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error('DATABASE_URL is required');
}

export const dataSourceOptions: DataSourceOptions = {
  type: 'postgres',
  url,
  entities: allEntities,
  migrations: [__dirname + '/migrations/*{.ts,.js}'],
  migrationsTableName: 'typeorm_migrations',
};

export const dataSource = new DataSource(dataSourceOptions);
