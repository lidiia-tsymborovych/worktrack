import {
  Body,
  Controller,
  Get,
  Patch,
  Post,
  Req,
  Res,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import type { AuthContext, AuthUser } from './auth-strategies/types';
import type { SessionMetadata } from 'src/lib/types/session-metadata';

import { AuthService } from './services/auth.service';
import { CookieService } from './services/cookie.service';
import { CurrentUser, Public, SessionId } from 'src/lib/decorators';

import {
  GoogleLinkGuard,
  GoogleLoginGuard,
  GoogleSignupGuard,
  LocalAuthGuard,
  RefreshGuard,
} from './guards';
import { CurrentAuth } from 'src/lib/decorators/current-auth.decorator';
import { RefreshToken } from 'src/lib/decorators/refresh-token.decorator';
import { ReqMetadata } from 'src/lib/decorators/req-metadata.decorator';
import {
  ACCOUNT_AUTH_ATTEMPTS_PER_MINUTE,
  CLIENT_AUTH_ATTEMPTS_PER_MINUTE,
  LimitPerAccount,
  LimitPerClient,
  LimitPerSession,
  REFRESHES_PER_MINUTE,
} from './rate-limit/rate-limit.decorators';
import { SuccessResponse } from './dtos/auth-responses.dto';
import {
  CompleteGoogleSignupDto,
  GoogleUserPayload,
  SignUpPayload,
} from './dtos/auth.dto';

import type { GoogleLinkRequest } from './dtos/auth.dto';
import { ConfigService } from '@nestjs/config';
import { ChangePasswordPayload } from './dtos/change-password-payload.dto';
import { CompleteGoogleLinkDto } from './dtos/complete-google-link.dto';
import { SessionService } from './services';
import { GoogleAuthService } from './services/google-auth.service';
import { Serialize } from 'src/lib/interceptors';
import { ForgotPasswordDto, ResetPasswordDto } from './dtos/reset-password.dto';
import { AuthErrorCode, authError } from './auth-error';
import { missingGoogleNames } from './auth-strategies/google';
import { NotInDemo } from 'src/demo/not-in-demo.guard';
import {
  GoogleLinkCallbackFilter,
  GoogleLoginCallbackFilter,
  GoogleSignupCallbackFilter,
} from './google-callback.filter';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly sessionService: SessionService,
    private readonly googleAuthService: GoogleAuthService,
    private readonly cookieService: CookieService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Sign-in and sign-up share this. Only sign-up may start a company, so an
   * unknown account on the sign-in path is refused — an invited person who
   * clicks it must use their invitation instead.
   */
  private async handleGoogleCallback(
    flow: 'login' | 'signup',
    googleUser: GoogleUserPayload,
    metadata: SessionMetadata,
    res: Response,
  ) {
    const frontendUrl =
      this.configService.getOrThrow<string>('app.frontendUrl');

    const result = await this.googleAuthService.validateGoogleLogin(googleUser);

    if (result.type === 'signup' && flow === 'login') {
      throw authError(AuthErrorCode.GOOGLE_NO_ACCOUNT);
    }

    if (result.type === 'login') {
      const tokens = await this.sessionService.createSession(
        result.user,
        metadata,
      );

      this.cookieService.setAuthCookies(
        res,
        tokens.access_token,
        tokens.refresh_token,
      );

      return res.redirect(`${frontendUrl}/`);
    }

    if (result.type === 'link') {
      const linkToken = await this.googleAuthService.createGoogleLinkToken(
        result.userId,
        result.googleId,
      );

      return res.redirect(`${frontendUrl}/google/link?token=${linkToken}`);
    }

    const signupToken = await this.googleAuthService.createGoogleSignupToken(
      result.googleUser,
    );

    // The sign-up page asks for the names Google didn't share from the start.
    const query = new URLSearchParams({ token: signupToken });
    for (const field of missingGoogleNames(result.googleUser)) {
      query.append('ask', field);
    }

    return res.redirect(`${frontendUrl}/google/signup?${query}`);
  }

  @Public()
  @Get('/google/signup')
  @UseGuards(GoogleSignupGuard)
  googleSignup() {}

  @Public()
  @Get('google/signup/callback')
  @UseFilters(GoogleSignupCallbackFilter)
  @UseGuards(GoogleSignupGuard)
  async googleSignupCallback(
    @CurrentUser() googleUser: GoogleUserPayload,
    @ReqMetadata() metadata: SessionMetadata,
    @Res() res: Response,
  ) {
    return this.handleGoogleCallback('signup', googleUser, metadata, res);
  }

  @Public()
  @Post('google/signup/complete')
  @Serialize(SuccessResponse)
  async completeGoogleSignup(
    @Body() dto: CompleteGoogleSignupDto,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    const tokens = await this.googleAuthService.completeGoogleSignup(
      dto,
      metadata,
    );

    this.cookieService.setAuthCookies(
      res,
      tokens.access_token,
      tokens.refresh_token,
    );

    return {
      success: true,
    };
  }

  @Public()
  @Get('/google')
  @UseGuards(GoogleLoginGuard)
  googleLogin() {}

  @Public()
  @Get('google/callback')
  @UseFilters(GoogleLoginCallbackFilter)
  @UseGuards(GoogleLoginGuard)
  async googleLoginCallback(
    @CurrentUser() googleUser: GoogleUserPayload,
    @ReqMetadata() metadata: SessionMetadata,
    @Res() res: Response,
  ) {
    return this.handleGoogleCallback('login', googleUser, metadata, res);
  }

  @Get('google/link')
  @UseGuards(GoogleLinkGuard)
  @NotInDemo('Google sign-in is off in the demo.')
  googleLink() {}

  @Get('google/link/callback')
  @UseFilters(GoogleLinkCallbackFilter)
  @UseGuards(GoogleLinkGuard)
  async googleLinkCallback(
    @Req() req: GoogleLinkRequest,
    @Res() res: Response,
  ) {
    const frontendUrl =
      this.configService.getOrThrow<string>('app.frontendUrl');

    await this.googleAuthService.completeGoogleLink(
      req.authContext.user.id,
      req.user,
    );

    return res.redirect(`${frontendUrl}/settings?google=linked`);
  }

  // Each request guesses the password once, so it is limited as sign-in is;
  // the body carries no email for the per-account limit.
  @LimitPerClient(CLIENT_AUTH_ATTEMPTS_PER_MINUTE)
  @Public()
  @Post('google/link/complete')
  @Serialize(SuccessResponse)
  async completeGoogleLinkWithPassword(
    @Body() dto: CompleteGoogleLinkDto,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    const tokens = await this.googleAuthService.completeGoogleLinkWithPassword(
      dto.token,
      dto.password,
      metadata,
    );

    this.cookieService.setAuthCookies(
      res,
      tokens.access_token,
      tokens.refresh_token,
    );

    return {
      success: true,
    };
  }

  @LimitPerClient(CLIENT_AUTH_ATTEMPTS_PER_MINUTE)
  @LimitPerAccount(ACCOUNT_AUTH_ATTEMPTS_PER_MINUTE)
  @Public()
  @Post('signup')
  @Serialize(SuccessResponse)
  async signup(
    @Body() payload: SignUpPayload,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    const user = await this.authService.signup(payload);

    const tokens = await this.sessionService.createSession(user, metadata);

    this.cookieService.setAuthCookies(
      res,
      tokens.access_token,
      tokens.refresh_token,
    );

    return {
      success: true,
    };
  }

  @LimitPerClient(CLIENT_AUTH_ATTEMPTS_PER_MINUTE)
  @LimitPerAccount(ACCOUNT_AUTH_ATTEMPTS_PER_MINUTE)
  @Public()
  @Post('signin')
  @Serialize(SuccessResponse)
  @UseGuards(LocalAuthGuard)
  async login(
    @CurrentUser() user: AuthUser,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    const tokens = await this.sessionService.createSession(user, metadata);

    this.cookieService.setAuthCookies(
      res,
      tokens.access_token,
      tokens.refresh_token,
    );

    return {
      success: true,
    };
  }

  @LimitPerSession(REFRESHES_PER_MINUTE)
  @Public()
  @Post('refresh')
  @Serialize(SuccessResponse)
  @UseGuards(RefreshGuard)
  async refresh(
    @CurrentAuth() auth: AuthContext,
    @RefreshToken() refreshToken: string,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    const tokens = await this.authService.refreshAccessToken(
      refreshToken,
      auth,
      metadata,
    );

    if (tokens.refresh_token) {
      this.cookieService.setAuthCookies(
        res,
        tokens.access_token,
        tokens.refresh_token,
      );
    } else {
      this.cookieService.setAccessTokenCookie(res, tokens.access_token);
    }

    return {
      success: true,
    };
  }

  @Post('logout')
  @Serialize(SuccessResponse)
  async logout(
    @SessionId() sessionId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    await this.authService.logout(sessionId);
    this.cookieService.clearAuthCookies(res);

    return {
      success: true,
    };
  }

  @Post('logout-all')
  @Serialize(SuccessResponse)
  async logoutAll(
    @CurrentUser() authUser: AuthUser,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    await this.authService.logoutAll(authUser.id);
    this.cookieService.clearAuthCookies(res);

    return {
      success: true,
    };
  }

  @LimitPerSession(ACCOUNT_AUTH_ATTEMPTS_PER_MINUTE)
  @LimitPerAccount(ACCOUNT_AUTH_ATTEMPTS_PER_MINUTE)
  @Patch('password')
  @Serialize(SuccessResponse)
  @NotInDemo('Passwords are off in the demo: its people sign in through it.')
  async changePassword(
    @CurrentUser() authUser: AuthUser,
    @SessionId() sessionId: string,
    @Body() body: ChangePasswordPayload,
  ): Promise<SuccessResponse> {
    await this.authService.changePassword(
      authUser.id,
      authUser.companyId,
      sessionId,
      body,
    );

    return {
      success: true,
    };
  }

  @LimitPerClient(CLIENT_AUTH_ATTEMPTS_PER_MINUTE)
  @LimitPerAccount(ACCOUNT_AUTH_ATTEMPTS_PER_MINUTE)
  @Public()
  @Post('forgot-password')
  @Serialize(SuccessResponse)
  async forgotPassword(
    @Body() dto: ForgotPasswordDto,
  ): Promise<SuccessResponse> {
    await this.authService.forgotPassword(dto.email);

    return {
      success: true,
    };
  }

  @LimitPerClient(CLIENT_AUTH_ATTEMPTS_PER_MINUTE)
  @Public()
  @Post('reset-password')
  @Serialize(SuccessResponse)
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @ReqMetadata() metadata: SessionMetadata,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SuccessResponse> {
    const tokens = await this.authService.resetPassword(
      dto.token,
      dto.newPassword,
      metadata,
    );

    this.cookieService.setAuthCookies(
      res,
      tokens.access_token,
      tokens.refresh_token,
    );

    return {
      success: true,
    };
  }
}
