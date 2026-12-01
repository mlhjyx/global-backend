import { Module } from "@nestjs/common";
import { PlatformCapabilityContributor } from "./platform-capability-contributor";

@Module({ providers: [PlatformCapabilityContributor] })
export class PlatformAuthorityModule {}
