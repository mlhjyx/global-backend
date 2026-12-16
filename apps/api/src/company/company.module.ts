import { ContentCurrentController } from './content-current.controller';
import { Module } from '@nestjs/common';
import { CompanyController } from './company.controller';
import { CompanyProfileSuggestionsController } from './company-profile-suggestions.controller';
import { MarketRecommendationsController } from './market-recommendations.controller';
import { CompanyService } from './company.service';
import { ComtradeMarketRecommendationService } from './comtrade-market-recommendation.service';
import { OnboardingFactsService } from './onboarding-facts.service';
import { UnderstandingPreviewService } from './understanding-preview.service';
import { CompanyUnderstandingRecomputeService } from './company-understanding-recompute.service';
import { ContentEvidenceService } from './content-evidence.service';
import {
  brokerBackedSearxSearch,
  SEARXNG_SEARCH,
  WebsiteCandidatesService,
} from './website-candidates';
import { SellerKnowledgeModule } from '../seller-knowledge/seller-knowledge.module';
import { PrismaService } from '../prisma/prisma.service';
import {
  buildToolBroker,
  sourcePolicyReaderFrom,
} from '../tools/tool-broker.factory';

@Module({
  imports: [SellerKnowledgeModule],
  controllers: [ContentCurrentController, CompanyController, MarketRecommendationsController, CompanyProfileSuggestionsController],
  providers: [
    CompanyService,
    ComtradeMarketRecommendationService,
    WebsiteCandidatesService,
    UnderstandingPreviewService,
    OnboardingFactsService,
    CompanyUnderstandingRecomputeService,
    ContentEvidenceService,
    {
      provide: SEARXNG_SEARCH,
      useFactory: (prisma: PrismaService) =>
        brokerBackedSearxSearch(
          buildToolBroker({
            sourcePolicyReader: sourcePolicyReaderFrom(prisma),
            prisma,
          }),
        ),
      inject: [PrismaService],
    },
  ],
})
export class CompanyModule {}
