import { Module } from "@nestjs/common";
import { MarketCandidatesModule } from "../market-candidates/market-candidates.module";
import { MarketCandidateGenerationsController } from "./generation.controller";
import { MarketCandidateGenerationRepository } from "./generation.repository";
import { MarketCandidateGenerationService } from "./generation.service";

@Module({
  imports: [MarketCandidatesModule],
  controllers: [MarketCandidateGenerationsController],
  providers: [
    MarketCandidateGenerationRepository,
    MarketCandidateGenerationService,
  ],
  exports: [MarketCandidateGenerationService],
})
export class MarketCandidateGenerationModule {}
