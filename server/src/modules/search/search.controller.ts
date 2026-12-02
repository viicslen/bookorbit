import { Controller, Get, Query } from '@nestjs/common';

import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { McpTool } from '../../common/decorators/mcp-tool.decorator';
import type { RequestUser } from '../../common/types/request-user';
import { GlobalSearchDto } from './dto/global-search.dto';
import { SearchService } from './search.service';

@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Get()
  @McpTool({
    name: 'search_library',
    description: 'Search the books, authors and series already in the libraries you can see.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', minLength: 2, maxLength: 200 },
        limit: { type: 'integer', minimum: 1, maximum: 10 },
        libraryId: { type: 'integer', minimum: 1 },
      },
      required: ['q'],
      additionalProperties: false,
    },
  })
  search(@Query() dto: GlobalSearchDto, @CurrentUser() user: RequestUser) {
    return this.searchService.search(user, dto);
  }
}
