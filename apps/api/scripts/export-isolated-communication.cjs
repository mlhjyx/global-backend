#!/usr/bin/env node
// Produce the separate, code-first contract without opening a socket or initialising any I/O.
require('reflect-metadata');
const { Global, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { SwaggerModule, DocumentBuilder } = require('@nestjs/swagger');
const { PrismaService } = require('../dist/prisma/prisma.service.js');
const { TokenVerifier } = require('../dist/auth/token-verifier.js');
const { ROLES_TO_SCOPES_POLICY } = require('../dist/auth/scopes.js');
const { CommunicationModule } = require('../dist/communication-ai/communication.controller.js');

async function main() {
  if (process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub') {
    throw new Error('Isolated contract export requires test + stub');
  }
  // Documentation-only DI. These instances never accept a request or start a database client.
  const tokens = [PrismaService, TokenVerifier, ROLES_TO_SCOPES_POLICY];
  class MetadataOnly {}
  Global()(MetadataOnly);
  Module({ providers: tokens.map(provide => ({ provide, useValue: Object.freeze({}) })), exports: tokens })(MetadataOnly);
  class ExportRoot {}
  Module({ imports: [MetadataOnly, CommunicationModule.isolated()] })(ExportRoot);
  const app = await NestFactory.create(ExportRoot, { logger: false, abortOnError: false });
  try {
    app.setGlobalPrefix('api/v1');
    const config = new DocumentBuilder().setTitle('Isolated communication').setVersion('1').addBearerAuth().build();
    const spec = SwaggerModule.createDocument(app, config);
    process.stdout.write(JSON.stringify(spec, null, 2) + '\n');
  } finally {
    await app.close();
  }
}
main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
