import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';

import { McpController } from './mcp.controller';
import { McpToolRegistry } from './mcp-tool.registry';

@Module({
  imports: [DiscoveryModule],
  controllers: [McpController],
  providers: [McpToolRegistry],
})
export class McpModule {}
