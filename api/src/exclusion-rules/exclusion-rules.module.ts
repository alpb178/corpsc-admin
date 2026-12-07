import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { IngestionModule } from '../ingestion/ingestion.module';
import { ExclusionRulesController } from './exclusion-rules.controller';
import { ExclusionRulesService } from './exclusion-rules.service';

@Module({
  // AuthModule for the guards; IngestionModule for the rollup that applies the rules.
  imports: [AuthModule, IngestionModule],
  controllers: [ExclusionRulesController],
  providers: [ExclusionRulesService],
})
export class ExclusionRulesModule {}
