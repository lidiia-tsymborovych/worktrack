import {
  Body,
  Controller,
  NotFoundException,
  Post,
  Req,
  Res,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';

import type { AuthContext } from 'src/auth/auth-strategies/types';
import { SuccessResponse } from 'src/auth/dtos/auth-responses.dto';
import {
  DEMO_SWITCHES_PER_MINUTE,
  DEMOS_PER_CLIENT_PER_HOUR,
  HOUR_MS,
  LimitPerClient,
  LimitPerSession,
} from 'src/auth/rate-limit/rate-limit.decorators';
import { CookieService } from 'src/auth/services/cookie.service';
import { Public } from 'src/lib/decorators';
import { CurrentAuth } from 'src/lib/decorators/current-auth.decorator';
import { ReqMetadata } from 'src/lib/decorators/req-metadata.decorator';
import { Serialize } from 'src/lib/interceptors';
import type { SessionMetadata } from 'src/lib/types/session-metadata';

import { DemoService } from './demo.service';
import { ViewAsPayload } from './dtos/view-as.dto';

const isJson = (req: Request) =>
  req.headers['content-type']?.split(';')[0].trim().toLowerCase() ===
  'application/json';

@Controller('demo')
export class DemoController {
  constructor(
    private readonly demoService: DemoService,
    private readonly cookieService: CookieService,
    private readonly configService: ConfigService,
  ) {}

  /** Builds a demo company and signs the visitor in as its owner. */
  @LimitPerClient(DEMOS_PER_CLIENT_PER_HOUR, HOUR_MS)
  @Public()
  @Post()
  @Serialize(SuccessResponse)
  async create(
    @Req() req: Request,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    // A page on another site can post a form here but can't send JSON, so it
    // can't swap a visitor's session for a demo one. The route reads no body,
    // so the JSON-only parser alone doesn't refuse the form.
    if (!isJson(req)) {
      throw new UnsupportedMediaTypeException('Send the request as JSON.');
    }

    this.assertEnabled();

    const tokens = await this.demoService.create(metadata);
    this.cookieService.setAuthCookies(
      res,
      tokens.access_token,
      tokens.refresh_token,
    );

    return { success: true };
  }

  /** Signs a demo visitor in as the company's owner, manager or employee. */
  @LimitPerSession(DEMO_SWITCHES_PER_MINUTE)
  @Post('view-as')
  @Serialize(SuccessResponse)
  async viewAs(
    @CurrentAuth() auth: AuthContext,
    @Body() body: ViewAsPayload,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    this.assertEnabled();

    const tokens = await this.demoService.viewAs(auth, body.role, metadata);
    this.cookieService.setAuthCookies(
      res,
      tokens.access_token,
      tokens.refresh_token,
    );

    return { success: true };
  }

  // Off unless DEMO_ENABLED: a deployment shows no demo by accident.
  private assertEnabled(): void {
    if (!this.configService.get<boolean>('app.demoEnabled')) {
      throw new NotFoundException('The demo is not available here.');
    }
  }
}
