import { SetMetadata } from '@nestjs/common';

export const IS_BOT_ROUTE_KEY = 'isBotRoute';
export const BotRoute = () => SetMetadata(IS_BOT_ROUTE_KEY, true);
