import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';

import { PasswordResetToken } from '../entities/password-reset-token.entity';
import { hashToken } from 'src/lib/utils/hash-token.util';
import { randomBytes } from 'crypto';
import { MailService } from 'src/mail/mail.service';
import { UsersService } from 'src/users/users.service';

import { AuthPolicyService } from './auth-policy.service';

// Sign-up and Google sign-in already tell whether an address has an account,
// under the same rate limits, so saying it here discloses nothing new.
export const NO_ACCOUNT_FOR_EMAIL =
  "No account for this email. Please make sure you're using the email associated with your WorkTrack account.";

@Injectable()
export class PasswordResetService {
  constructor(
    @InjectRepository(PasswordResetToken)
    private readonly repo: Repository<PasswordResetToken>,
    private readonly configService: ConfigService,
    private readonly mailService: MailService,
    private readonly usersService: UsersService,
    private readonly authPolicyService: AuthPolicyService,
  ) {}

  async createToken(userId: string): Promise<string> {
    await this.repo.delete({
      userId,
    });

    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);

    const expiresInMs = this.configService.getOrThrow<number>(
      'auth.passwordReset.expiresInMs',
    );

    const resetToken = this.repo.create({
      userId,
      tokenHash,
      expiresAt: new Date(Date.now() + expiresInMs),
    });

    await this.repo.save(resetToken);

    return token;
  }

  /** The token while it can still be used, read without using it up. */
  async findUsableToken(token: string): Promise<PasswordResetToken> {
    const resetToken = await this.repo.findOne({
      where: { tokenHash: hashToken(token) },
    });

    return this.assertUsable(resetToken);
  }

  async consumeToken(
    token: string,
    manager: EntityManager,
  ): Promise<PasswordResetToken> {
    const tokenHash = hashToken(token);

    const resetToken = this.assertUsable(
      await manager
        .getRepository(PasswordResetToken)
        .createQueryBuilder('resetToken')
        .setLock('pessimistic_write')
        .where('resetToken.tokenHash = :tokenHash', { tokenHash })
        .getOne(),
    );

    resetToken.usedAt = new Date();

    await manager.getRepository(PasswordResetToken).save(resetToken);

    return resetToken;
  }

  private assertUsable(
    resetToken: PasswordResetToken | null,
  ): PasswordResetToken {
    if (
      !resetToken ||
      resetToken.usedAt ||
      resetToken.expiresAt <= new Date()
    ) {
      throw new UnauthorizedException(
        'This reset link has expired or was already used.',
      );
    }

    return resetToken;
  }

  async requestPasswordReset(email: string): Promise<void> {
    const user = await this.usersService.findByEmailWithCompany(email);

    if (!user) {
      throw new NotFoundException(NO_ACCOUNT_FOR_EMAIL);
    }

    // A deactivated account, a suspended company or a demo one gets the same
    // answer as any other account, only without the email, so the answer says
    // nothing of it. A demo account has no password to reset.
    if (
      !this.authPolicyService.hasAccess(user) ||
      user.company?.demoExpiresAt
    ) {
      return;
    }

    const token = await this.createToken(user.id);

    const frontendUrl =
      this.configService.getOrThrow<string>('app.frontendUrl');

    const resetUrl = `${frontendUrl}/reset-password?token=${encodeURIComponent(token)}`;

    await this.mailService.sendPasswordResetEmail(user.email, resetUrl);
  }
}
