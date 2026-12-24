import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { WorkspaceAccessGuard } from '../../auth/guards/workspace-access.guard.js';
import { CurrentOrg } from '../../common/decorators/current-org.decorator.js';
import { CurrentUser } from '../../common/decorators/current-user.decorator.js';
import { NoStore } from '../../common/decorators/no-store.decorator.js';
import { Public } from '../../common/decorators/public.decorator.js';
import {
  BridgeInboundMessageDto,
  CreateWorkshopInstallationDto,
  ImportWorkshopPluginDto,
  UpdateBridgeBindingDto,
  UpdateWorkshopInstallationDto,
} from './workshop.dto.js';
import { WorkshopBridgeBindingsService } from './workshop-bridge-bindings.service.js';
import { WorkshopBridgeService } from './workshop-bridge.service.js';
import { WorkshopService } from './workshop.service.js';

@ApiTags('Workshop')
@ApiBearerAuth('bearerAuth')
@UseGuards(WorkspaceAccessGuard)
@Controller('api/workshop')
export class WorkshopController {
  constructor(
    private readonly workshopService: WorkshopService,
    private readonly bridgeService: WorkshopBridgeService,
    private readonly bridgeBindingsService: WorkshopBridgeBindingsService,
  ) {}

  @Get('catalog')
  @NoStore()
  @ApiOperation({ operationId: 'workshop_catalog_list', summary: 'List builtin and workspace Workshop plugins' })
  @ApiOkResponse({ description: 'Workshop plugin catalog' })
  listCatalog(@CurrentOrg() orgId: string | null) {
    return this.workshopService.listCatalog(orgId);
  }

  @Post('catalog/import')
  @ApiOperation({ operationId: 'workshop_catalog_import', summary: 'Import a declarative Workshop plugin manifest' })
  @ApiOkResponse({ description: 'Imported plugin manifest' })
  importPlugin(
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Body() body: ImportWorkshopPluginDto,
  ) {
    return this.workshopService.importPlugin(orgId, userId, body);
  }

  @Get('installations')
  @NoStore()
  @ApiOperation({ operationId: 'workshop_installations_list', summary: 'List Workshop installations in the active workspace' })
  @ApiOkResponse({ description: 'Workshop installations' })
  listInstallations(@CurrentOrg() orgId: string | null) {
    return this.workshopService.listInstallations(orgId);
  }

  @Post('installations')
  @ApiOperation({ operationId: 'workshop_installations_create', summary: 'Create a Workshop installation' })
  @ApiOkResponse({ description: 'Created installation and one-time issued credentials' })
  createInstallation(
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Body() body: CreateWorkshopInstallationDto,
  ) {
    return this.workshopService.createInstallation(orgId, userId, body);
  }

  @Patch('installations/:installationId')
  @ApiOperation({ operationId: 'workshop_installations_update', summary: 'Update a Workshop installation' })
  @ApiOkResponse({ description: 'Updated installation' })
  updateInstallation(
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Param('installationId') installationId: string,
    @Body() body: UpdateWorkshopInstallationDto,
  ) {
    return this.workshopService.updateInstallation(orgId, installationId, body, userId);
  }

  @Delete('installations/:installationId')
  @ApiOperation({ operationId: 'workshop_installations_delete', summary: 'Delete a Workshop installation' })
  @ApiOkResponse({ description: 'Deleted installation' })
  deleteInstallation(
    @CurrentOrg() orgId: string | null,
    @Param('installationId') installationId: string,
  ) {
    return this.workshopService.deleteInstallation(orgId, installationId);
  }

  @Post('installations/:installationId/test')
  @ApiOperation({ operationId: 'workshop_installations_test', summary: 'Run connectivity ping or preflight check for an installation' })
  @ApiOkResponse({ description: 'Diagnostic check results' })
  testInstallation(
    @CurrentOrg() orgId: string | null,
    @Param('installationId') installationId: string,
  ) {
    return this.workshopService.testInstallation(orgId, installationId);
  }

  @Post('installations/:installationId/rotate-secret')
  @ApiOperation({ operationId: 'workshop_installations_rotate_secret', summary: 'Rotate webhook signing secret for an installation' })
  @ApiOkResponse({ description: 'New one-time signing secret' })
  rotateSecret(
    @CurrentOrg() orgId: string | null,
    @Param('installationId') installationId: string,
  ) {
    return this.workshopService.rotateSecret(orgId, installationId);
  }

  @Get('installations/:installationId/deliveries')
  @NoStore()
  @ApiOperation({ operationId: 'workshop_installations_deliveries', summary: 'List recent inbound/outbound webhook delivery logs' })
  @ApiOkResponse({ description: 'Recent delivery logs' })
  listDeliveries(
    @CurrentOrg() orgId: string | null,
    @Param('installationId') installationId: string,
  ) {
    return this.workshopService.listDeliveries(orgId, installationId);
  }

  @Get('installations/:installationId/turn-usage-overview')
  @NoStore()
  @ApiOperation({ operationId: 'workshop_installations_turn_usage_overview', summary: 'Get recent per-bot turn usage overview for a Turn Usage installation' })
  @ApiOkResponse({ description: 'Turn usage overview' })
  getTurnUsageOverview(
    @CurrentOrg() orgId: string | null,
    @Param('installationId') installationId: string,
    @Query('days') days?: string,
  ) {
    const parsedDays = days ? Number(days) : 7;
    return this.workshopService.getTurnUsageOverview(
      orgId,
      installationId,
      Number.isFinite(parsedDays) ? parsedDays : 7,
    );
  }

  @Get('installations/:installationId/bindings')
  @NoStore()
  @ApiOperation({ operationId: 'workshop_installations_bindings', summary: 'List external chat to BubAI channel bindings with resolved policies and activity' })
  @ApiOkResponse({ description: 'External channel bindings' })
  listBindings(
    @CurrentOrg() orgId: string | null,
    @Param('installationId') installationId: string,
  ) {
    return this.bridgeBindingsService.listBindings(orgId, installationId);
  }

  @Patch('installations/:installationId/bindings/:bindingId')
  @ApiOperation({ operationId: 'workshop_installations_binding_update', summary: 'Update a single external chat binding policy, bot routing, or isolation mode' })
  @ApiOkResponse({ description: 'Updated external channel binding' })
  updateBinding(
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Param('installationId') installationId: string,
    @Param('bindingId') bindingId: string,
    @Body() body: UpdateBridgeBindingDto,
  ) {
    return this.bridgeBindingsService.updateBinding(orgId, userId, installationId, bindingId, body);
  }

  @Post('installations/:installationId/bindings/sync-chats')
  @ApiOperation({ operationId: 'workshop_installations_bindings_sync_chats', summary: 'Sync remote platform chats into isolated bridge bindings' })
  @ApiOkResponse({ description: 'Synced external channel bindings' })
  syncBindingChats(
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Param('installationId') installationId: string,
  ) {
    return this.bridgeBindingsService.syncRemoteChats(orgId, userId, installationId);
  }

  @Get('installations/:installationId/bindings/:bindingId/messages')
  @NoStore()
  @ApiOperation({ operationId: 'workshop_installations_binding_messages', summary: 'List messages and threads inside an external bridge binding' })
  @ApiOkResponse({ description: 'Bridge binding messages' })
  listBindingMessages(
    @CurrentOrg() orgId: string | null,
    @Param('installationId') installationId: string,
    @Param('bindingId') bindingId: string,
    @Query('limit') limit?: string,
    @Query('threadId') threadId?: string,
    @Query('before') before?: string,
  ) {
    return this.bridgeBindingsService.listBindingMessages(orgId, installationId, bindingId, {
      limit,
      threadId,
      before,
    });
  }

  @Post('bridge/messages')
  @ApiOperation({ operationId: 'workshop_bridge_ingest_message', summary: 'Ingest a normalized message from an external IM bridge worker' })
  @ApiOkResponse({ description: 'Ingested bridge message result' })
  ingestBridgeMessage(
    @CurrentOrg() orgId: string | null,
    @CurrentUser() userId: string,
    @Body() body: BridgeInboundMessageDto,
  ) {
    return this.bridgeService.ingestMessage(orgId, userId, body);
  }

  @Public()
  @Post('webhooks/:installationId')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ operationId: 'workshop_webhook_ingress', summary: 'Unified stateless inbound webhook ingress for remote bots and IM bridges' })
  @ApiOkResponse({ description: 'Webhook acknowledgement or challenge response' })
  handleInboundWebhook(
    @Param('installationId') installationId: string,
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: Record<string, unknown>,
    @Req() req: Request & { rawBody?: Buffer },
  ) {
    return this.workshopService.handleInboundWebhook(installationId, headers, body, req.rawBody);
  }
}
