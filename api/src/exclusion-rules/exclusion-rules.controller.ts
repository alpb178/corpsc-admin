import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Role } from '@prisma/client';
import { ExclusionRulesService } from './exclusion-rules.service';
import { ExclusionCriteriaDto, ExclusionRuleDto, UpdateExclusionRuleDto } from './dto/exclusion-rule.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser, type AuthUser } from '../auth/decorators/current-user.decorator';

@ApiTags('exclusion-rules')
@ApiBearerAuth()
@Controller('projects/:slug/exclusion-rules')
@UseGuards(JwtAuthGuard, RolesGuard)
// Deciding which visits don't count changes every figure of a site: admins only.
@Roles(Role.ADMIN)
export class ExclusionRulesController {
  constructor(private readonly rules: ExclusionRulesService) {}

  @Get()
  @ApiOperation({ summary: "A site's exclusion rules, and whether rules apply to it" })
  list(@Param('slug') slug: string) {
    return this.rules.list(slug);
  }

  @Post('preview')
  @ApiOperation({ summary: 'What a rule would exclude from the last 30 days, without saving it' })
  preview(@Param('slug') slug: string, @Body() dto: ExclusionCriteriaDto) {
    return this.rules.preview(slug, dto);
  }

  @Post()
  @ApiOperation({ summary: 'Creates a rule and recomputes every day that still has raw events' })
  create(@Param('slug') slug: string, @Body() dto: ExclusionRuleDto, @CurrentUser() user: AuthUser) {
    return this.rules.create(slug, dto, user.id);
  }

  @Patch(':id')
  @ApiOperation({ summary: 'Changes, pauses or resumes a rule, and recomputes' })
  update(
    @Param('slug') slug: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateExclusionRuleDto,
  ) {
    return this.rules.update(slug, id, dto);
  }

  // 200 with a body, not 204: the answer says which days were recomputed.
  @Delete(':id')
  @ApiOperation({ summary: 'Deletes a rule; its visits count again where the raw events allow' })
  remove(@Param('slug') slug: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.rules.remove(slug, id);
  }
}
