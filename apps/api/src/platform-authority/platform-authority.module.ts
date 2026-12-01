import { Module } from "@nestjs/common";
import { PlatformCapabilityContributor } from "./platform-capability-contributor";

import { JwksPlatformTechnicalQuoteServiceAuthenticationVerifier } from "./platform-technical-quote-jwks-verifier";
import {
  PlatformTechnicalQuoteAuthenticationReadinessContributor,
  PlatformTechnicalQuoteServiceAuthenticationVerifier,
} from "./platform-technical-quote-service-auth";

@Module({
  providers: [
    PlatformCapabilityContributor,
    {
      provide: PlatformTechnicalQuoteServiceAuthenticationVerifier,
      useFactory: () =>
        new JwksPlatformTechnicalQuoteServiceAuthenticationVerifier(),
    },
    PlatformTechnicalQuoteAuthenticationReadinessContributor,
  ],
})
export class PlatformAuthorityModule {}
