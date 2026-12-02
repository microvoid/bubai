import { Body, Controller, Delete, Get, Param, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { OkResponseDto } from '../../common/dto/ok-response.dto.js';
import { ReminderListResponseDto, SetReminderDto } from './dto/reminder.dto.js';
import { RemindersService } from './reminders.service.js';

@ApiTags('Reminders')
@ApiBearerAuth('bearerAuth')
@NoStore()
@UseGuards(WorkspaceAccessGuard)
@Controller('api/reminders')
export class RemindersController {
  constructor(private readonly service: RemindersService) {}

  @Get()
  @ApiOperation({ operationId: 'reminders_list', summary: 'List active message reminders' })
  @ApiOkResponse({ type: ReminderListResponseDto })
  list(@CurrentUser() userId: string, @CurrentOrg() orgId: string | null) {
    return this.service.listReminders(userId, orgId);
  }

  @Put(':messageId')
  @ApiOperation({ operationId: 'reminders_set', summary: 'Create or update a message reminder' })
  @ApiOkResponse({ type: OkResponseDto })
  set(
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Param('messageId') messageId: string,
    @Body() body: SetReminderDto,
  ) {
    return this.service.setReminder(userId, orgId, messageId, body);
  }

  @Delete(':messageId')
  @ApiOperation({ operationId: 'reminders_delete', summary: 'Delete a message reminder' })
  @ApiOkResponse({ type: OkResponseDto })
  remove(
    @CurrentUser() userId: string,
    @CurrentOrg() orgId: string | null,
    @Param('messageId') messageId: string,
  ) {
    return this.service.deleteReminder(userId, orgId, messageId);
  }
}
