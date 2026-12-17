import { Module } from '@nestjs/common'
import { IrisPayService } from './iris-pay.service'
import { IrisPayApiClient } from './iris-pay-api-client'
import { IrisPayController } from './iris-pay.controller'
import { ConfigModule } from '@nestjs/config'
import { HttpModule } from '@nestjs/axios'
import { JwtModule } from '@nestjs/jwt'
import { PrismaModule } from '../prisma/prisma.module'
import { CampaignModule } from '../campaign/campaign.module'
import { DonationsModule } from '../donations/donations.module'
import { PaymentSessionService } from './services/payment-session.service'
import { PaymentSessionGuard } from './guards/payment-session.guard'
import { VaultModule } from '../vault/vault.module'
import { EmailService } from '../email/email.service'
import { TemplateService } from '../email/template.service'
import { IrisPaymentStatusTask } from './tasks/iris-payment-status.task'

@Module({
  imports: [
    ConfigModule,
    HttpModule,
    JwtModule.register({}),
    PrismaModule,
    CampaignModule,
    DonationsModule,
    VaultModule,
  ],
  controllers: [IrisPayController],
  providers: [
    IrisPayService,
    IrisPayApiClient,
    PaymentSessionService,
    PaymentSessionGuard,
    IrisPaymentStatusTask,
    EmailService,
    TemplateService,
  ],
  exports: [PaymentSessionService],
})
export class IrisPayModule {}
