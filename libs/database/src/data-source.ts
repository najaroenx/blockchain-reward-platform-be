import 'dotenv/config';
import { DataSource } from 'typeorm';
import { postgresDataSourceOptions } from './postgres-data-source-options';

const url = process.env.DATABASE_URL;
if (!url) {
  throw new Error('DATABASE_URL is required');
}

export const dataSourceOptions = postgresDataSourceOptions(url);

export const dataSource = new DataSource(dataSourceOptions);
