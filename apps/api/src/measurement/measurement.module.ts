import { Module } from "@nestjs/common";
import { MeasurementController } from "./measurement.controller";
import { MeasurementService } from "./measurement.service";
import { SourceYieldService } from "./source-yield";

@Module({
  controllers: [MeasurementController],
  providers: [MeasurementService, SourceYieldService],
})
export class MeasurementModule {}
