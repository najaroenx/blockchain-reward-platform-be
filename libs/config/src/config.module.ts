import { Global, Module } from '@nestjs/common';
import { ApiEnvSchema } from './env.schema';
import { ConfigService } from './config.service';

export class ConfigurationError extends Error {}

function loadEnv() {
  const result = ApiEnvSchema.safeParse(process.env);
  if (!result.success) {
    // Never include input values here, only field names/messages — mirrors Python's
    // ConfigurationError, which deliberately never surfaces secret values.
    const problems = result.error.issues.map(
      (issue) => issue.path.join('.') || issue.message,
    );
    throw new ConfigurationError(
      `Invalid configuration: ${problems.join(', ')}`,
    );
  }
  return result.data;
}

@Global()
@Module({
  providers: [
    {
      provide: ConfigService,
      useFactory: () => new ConfigService(loadEnv()),
    },
  ],
  exports: [ConfigService],
})
export class AppConfigModule {}
