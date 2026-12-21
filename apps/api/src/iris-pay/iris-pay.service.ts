import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import { createHmac, randomUUID, timingSafeEqual } from 'crypto'
import { IRISCreateCheckoutSessionDto } from './dto/create-iris-pay.dto'

import { IrisHookHash, PayeBank } from './entities/iris-pay.types'
import { IrisPayApiClient } from './iris-pay-api-client'
import { ConfigService } from '@nestjs/config'
import axios from 'axios'
import { IrisCreateCustomerDto } from './dto/create-iris-customer'
import { PrismaService } from '../prisma/prisma.service'
import { CampaignService } from '../campaign/campaign.service'
import { DonationsService } from '../donations/donations.service'
import { FinishPaymentDto } from './dto/finish-payment.dto'
import { CampaignState, PaymentProvider, PaymentStatus, PaymentType, Prisma } from '@prisma/client'
import { PaymentData } from '../donations/helpers/payment-intent-helpers'
import { isFinal } from '../donations/helpers/donation-status-updates'
import { VaultService } from '../vault/vault.service'
import { EmailService } from '../email/email.service'
import {
  IrisPaymentFailedEmailDto,
  IrisPaymentFailedInternalEmailDto,
} from '../email/template.interface'

// First key of the two-key advisory lock taken per IRIS payment, so these
// locks can't collide with advisory locks taken elsewhere.
const IRIS_PAYMENT_LOCK_NAMESPACE = 4747

type IrisDonationMetadata = {
  payerName?: string
  payerIban?: string
  payerBank?: PayeBank
  payeeName?: string
  payeeIban?: string
  payeeBank?: PayeBank
  reasonForFail?: string
  irisTransactionId?: string
  verifiedAt?: string
  // When IRIS first reported CONFIRMED; the settle timer starts here
  confirmedAt?: string
}

export interface FinalizeResult {
  status: PaymentStatus
  donationId?: string
  reason?: string
}

@Injectable()
export class IrisPayService {
  private readonly irisWebhookSecret: string
  private readonly settleMinutes: number
  constructor(
    private config: ConfigService,
    private irisApi: IrisPayApiClient,
    private prismaService: PrismaService,
    private campaignService: CampaignService,
    private donationsService: DonationsService,
    private vaultService: VaultService,
    private emailService: EmailService,
  ) {
    this.irisWebhookSecret = this.config.get<string>('iris.irisWebhookSecret', '')
    const settleMinutes = Number(this.config.get<number>('iris.settleMinutes', 5))
    this.settleMinutes = Number.isFinite(settleMinutes) && settleMinutes >= 0 ? settleMinutes : 5
  }

  // Signs a paymentId so the value we hand to IRIS (and that IRIS echoes back
  // on its webhook) can be authenticated server-side. Format is
  // `<paymentId>.<hmac>` — paymentId stays readable, the HMAC proves the pair
  // was produced by us and wasn't tampered with in transit.
  signPaymentId(paymentId: string): string {
    const mac = this.toUrlSafe(
      createHmac('sha256', this.irisWebhookSecret).update(paymentId).digest('base64'),
    )
    return `${paymentId}.${mac}`
  }

  // Reverses `signPaymentId` and rejects any state the attacker didn't get
  // from us. Throws UnauthorizedException on malformed or mismatched input.
  verifySignedState(state: string): string {
    const dotIndex = state.indexOf('.')
    if (dotIndex === -1) {
      throw new UnauthorizedException('Invalid webhook state format')
    }
    const paymentId = state.slice(0, dotIndex)
    const mac = state.slice(dotIndex + 1)
    const expected = this.toUrlSafe(
      createHmac('sha256', this.irisWebhookSecret).update(paymentId).digest('base64'),
    )
    const macBuf = new Uint8Array(Buffer.from(mac))
    const expectedBuf = new Uint8Array(Buffer.from(expected))
    if (macBuf.length !== expectedBuf.length || !timingSafeEqual(macBuf, expectedBuf)) {
      throw new UnauthorizedException('Invalid webhook signature')
    }
    return paymentId
  }

  // Older @types/node don't expose 'base64url' on BinaryToTextEncoding, so
  // produce base64 then strip padding and swap the URL-unsafe characters —
  // equivalent output, same tamper resistance.
  private toUrlSafe(b64: string): string {
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }

  // Rejects any redirect URL whose origin doesn't match APP_URL. IRIS forwards
  // the user here after payment, so an attacker-supplied host would be a free
  // phishing vector. Using origin (scheme + host + port) keeps dev-on-http
  // working when APP_URL itself is http://localhost:<port>, while prod stays
  // strict because APP_URL is https.
  private validateRedirectUrl(url: string | undefined, field: 'successUrl' | 'errorUrl'): void {
    if (url === undefined) return
    const appUrl = this.config.get<string>('APP_URL', '')
    let allowed: URL
    try {
      allowed = new URL(appUrl)
    } catch {
      Logger.error(`APP_URL is not a valid URL: ${appUrl}`)
      throw new InternalServerErrorException('Server misconfigured')
    }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new BadRequestException(`Invalid ${field}`)
    }
    if (parsed.protocol !== allowed.protocol || parsed.host !== allowed.host) {
      throw new BadRequestException(`${field} origin not allowed`)
    }
  }

  async createWebhook(
    paymentId: string,
    irisRegisterWebhookDto?: IRISCreateCheckoutSessionDto,
  ): Promise<string> {
    const APP_URL = this.config.get<string>('APP_URL')
    return this.irisApi.createHook({
      url: `${APP_URL}/api/v1/iris-pay/webhook`,
      // Signed so the webhook can authenticate IRIS's callback without trusting
      // the raw paymentId — anyone with the UUID alone can't forge this.
      state: this.signPaymentId(paymentId),
    })
  }

  async verifyPayment(body: { hookHash: string }): Promise<IrisHookHash> {
    return this.irisApi.getPaymentStatus(body.hookHash)
  }

  async createCustomer(irisCreateCustomerDto: IrisCreateCustomerDto): Promise<string> {
    try {
      const found = await this.irisApi.findCustomer(irisCreateCustomerDto.email)
      if (found?.userHash) {
        Logger.debug('IRIS customer found by email')
        return found.userHash
      }
    } catch (err) {
      if (!this.isEmailNotFoundError(err)) {
        throw err
      }
      // emailNotFound — fall through to signup.
    }

    const APP_URL = this.config.get('APP_URL', '')
    Logger.debug('IRIS Customer not found. Creating new one')
    const created = await this.irisApi.signupCustomer({
      ...irisCreateCustomerDto,
      webhookUrl: `${APP_URL}/api/v1/iris-pay/webhook/customer`,
      identityHash: `${randomUUID()}`,
    })
    if (!created?.userHash) {
      throw new InternalServerErrorException('IRIS signup did not return a userHash')
    }
    return created.userHash
  }

  // IRIS reports an unknown email as HTTP 400 with body `{code: "emailNotFound"}`.
  // Treated as a soft "not found" so `createCustomer` can fall through to signup;
  // any other failure is a hard error and propagates.
  private isEmailNotFoundError(err: unknown): boolean {
    return (
      axios.isAxiosError(err) &&
      err.response?.status === 400 &&
      (err.response.data as { code?: string } | undefined)?.code === 'emailNotFound'
    )
  }

  async createCheckout(irisCreateCheckoutDto: IRISCreateCheckoutSessionDto) {
    // Reject off-host redirect URLs before we hand them to IRIS. IRIS forwards
    // the user there after payment, so an attacker-supplied host turns this
    // into a free phishing redirect.
    this.validateRedirectUrl(irisCreateCheckoutDto.successUrl, 'successUrl')
    this.validateRedirectUrl(irisCreateCheckoutDto.errorUrl, 'errorUrl')

    const campaign = await this.campaignService.getCampaignById(irisCreateCheckoutDto.campaignId)
    await this.campaignService.validateCampaign(campaign)

    const paymentId = randomUUID()

    const userObj: IrisCreateCustomerDto = {
      email: irisCreateCheckoutDto.email,
      name: irisCreateCheckoutDto.name,
      family: irisCreateCheckoutDto.family,
    }
    const [userHashRes, webhookRes] = await Promise.allSettled([
      this.createCustomer(userObj),
      this.createWebhook(paymentId, irisCreateCheckoutDto),
    ])

    console.log(userHashRes, webhookRes as any)

    if (userHashRes.status !== 'fulfilled' || webhookRes.status !== 'fulfilled') {
      throw new InternalServerErrorException(
        "Couldn't initiate IRIS checkout at this time.\n Please try again later",
      )
    }
    const userHash = userHashRes.value
    const hookHash = webhookRes.value

    await this.prismaService.$transaction(async (tx) => {
      const vault = await tx.vault.findFirstOrThrow({ where: { campaignId: campaign.id } })

      await tx.payment.create({
        data: {
          id: paymentId,
          extPaymentIntentId: hookHash,
          extCustomerId: userHash,
          extPaymentMethodId: '',
          provider: PaymentProvider.irispay,
          type: PaymentType.single,
          status: PaymentStatus.initial,
          currency: campaign.currency,
          amount: irisCreateCheckoutDto.amount,
          chargedAmount: irisCreateCheckoutDto.amount,
          billingName: irisCreateCheckoutDto.billingName,
          billingEmail: irisCreateCheckoutDto.billingEmail,
          donations: {
            create: {
              amount: irisCreateCheckoutDto.amount,
              type: irisCreateCheckoutDto.type,
              targetVault: { connect: { id: vault.id } },
              person:
                irisCreateCheckoutDto.isAnonymous || !irisCreateCheckoutDto.personId
                  ? {}
                  : { connect: { id: irisCreateCheckoutDto.personId } },
            },
          },
        },
      })
    })

    return {
      paymentId,
      hookHash,
      userHash,
    }
  }

  // Serialises every status change of one IRIS payment across both API
  // instances. The webhook, the frontend's /finalize call and the cron jobs can
  // all touch the same payment at the same moment; holding a Postgres
  // transaction-scoped advisory lock keyed on the paymentId makes them run one
  // after another, so each re-reads the latest state and side effects (vault
  // changes, emails) happen exactly once. The lock is released automatically
  // when the transaction ends, including when the instance dies.
  private async withPaymentLock<T>(paymentId: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.prismaService.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(${IRIS_PAYMENT_LOCK_NAMESPACE}::int, hashtext(${paymentId}::text))) AS payment_lock`
          return fn()
        },
        { maxWait: 10_000, timeout: 60_000 },
      )
    } catch (error) {
      // P2028: could not start or finish the lock transaction in time. Report
      // it as "try again later" so /finalize keeps the session and the
      // frontend falls back to its pending state.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028') {
        Logger.warn(`IRIS payment lock timed out for paymentId=${paymentId}`)
        throw new ServiceUnavailableException('payment_busy')
      }
      throw error
    }
  }

  private findPaymentForUpdate(paymentId: string) {
    return this.prismaService.payment.findUnique({
      where: { id: paymentId },
      include: {
        donations: {
          include: {
            targetVault: { include: { campaign: true } },
            metadata: true,
          },
        },
      },
    })
  }

  /**
   * Asks IRIS for the payment's status and moves it along:
   *
   * - CONFIRMED → `pending_approval`. The payer's bank can still reject it, so
   *   the vault is not touched yet. We remember when IRIS first said CONFIRMED.
   * - CONFIRMED for at least `iris.settleMinutes` → `succeeded` (vault is
   *   incremented and the websocket event sent by `updateDonationPayment`).
   * - FAILED → `declined`; the donor and the billing admin are emailed.
   *
   * Called by the webhook, the frontend's /finalize and the every-minute cron
   * job for payments still in `pending_approval`.
   */
  async finalizePayment(paymentId: string): Promise<FinalizeResult> {
    return this.withPaymentLock(paymentId, () => this.finalizePaymentLocked(paymentId))
  }

  private async finalizePaymentLocked(paymentId: string): Promise<FinalizeResult> {
    const payment = await this.findPaymentForUpdate(paymentId)

    if (!payment || payment.donations.length === 0) {
      throw new NotFoundException('unknown_payment')
    }

    const donation = payment.donations[0]
    const previousIris = this.extractIrisMetadata(donation.metadata)

    // Idempotency: once the payment is in a final state (see the repo's
    // central status policy in `donation-status-updates.ts`), re-polling IRIS
    // and re-writing would repeat work — `shouldAllowStatusChange` inside
    // `updateDonationPayment` would reject the write anyway. Short-circuit
    // before the external call so webhook replays and duplicate /finalize
    // calls are cheap. Late bank rejections of `succeeded` payments are
    // handled separately by `recheckSettledPayment`.
    if (isFinal(payment.status)) {
      return {
        status: payment.status,
        donationId: donation.id,
        reason: previousIris?.reasonForFail,
      }
    }

    const hookHash = payment.extPaymentIntentId
    const campaign = donation.targetVault.campaign

    const irisResult = await this.fetchIrisStatus(paymentId, hookHash)

    if (
      irisResult.currency &&
      campaign.currency &&
      irisResult.currency.toLowerCase() !== campaign.currency.toLowerCase()
    ) {
      Logger.error(
        `IRIS/campaign currency mismatch: iris=${irisResult.currency} campaign=${campaign.currency} paymentId=${paymentId}`,
      )
      throw new ConflictException('currency_mismatch')
    }

    const irisAmount = this.parseIrisSum(irisResult.sum)
    if (irisAmount !== payment.amount) {
      Logger.warn(
        `IRIS/DB amount mismatch: iris=${irisAmount} db=${payment.amount} paymentId=${paymentId}. Using IRIS amount.`,
      )
    }

    const irisStatus = this.mapStatusToPaymentStatus(irisResult.status)
    // Written the first time IRIS says CONFIRMED and never overwritten while it
    // keeps saying so; dropped if IRIS reports anything else in between.
    const confirmedAt =
      irisStatus === PaymentStatus.pending_approval
        ? previousIris?.confirmedAt ?? new Date().toISOString()
        : undefined
    const status =
      irisStatus === PaymentStatus.pending_approval && this.hasSettled(confirmedAt)
        ? PaymentStatus.succeeded
        : irisStatus

    const paymentData: PaymentData = {
      paymentIntentId: hookHash,
      netAmount: irisAmount,
      chargedAmount: irisAmount,
      currency: campaign.currency.toLowerCase(),
      paymentProvider: PaymentProvider.irispay,
      billingName: payment.billingName ?? undefined,
      billingEmail: payment.billingEmail ?? undefined,
      personId: donation.personId ?? undefined,
      type: donation.type,
    }

    const updated = await this.donationsService.updateDonationPayment(campaign, paymentData, status)

    await this.storeIrisMetadata(donation.id, irisResult, donation.metadata, confirmedAt)

    if (status === PaymentStatus.declined && payment.status !== PaymentStatus.declined && updated) {
      await this.notifyPaymentFailed({
        paymentId: payment.id,
        donationId: donation.id,
        hookHash,
        amount: irisAmount,
        currency: campaign.currency,
        campaignName: campaign.title,
        campaignCompleted: campaign.state === CampaignState.complete,
        billingName: payment.billingName,
        billingEmail: payment.billingEmail,
        reason: irisResult.reasonForFail,
        lateReversal: false,
      })
    }

    return {
      status,
      donationId: updated?.id,
      reason: irisResult.reasonForFail,
    }
  }

  /**
   * Safety net for a bank rejecting a payment after we already counted it.
   * Re-asks IRIS about a `succeeded` IRIS payment; if IRIS now says FAILED the
   * payment becomes `declined`, the vault is decremented and the donor and
   * billing admin are emailed. Any other answer leaves the payment untouched.
   *
   * Called by the hourly cron job for payments settled in the last
   * `iris.lateCheckHours` hours. Returns the payment's status afterwards.
   */
  async recheckSettledPayment(paymentId: string): Promise<PaymentStatus | undefined> {
    return this.withPaymentLock(paymentId, async () => {
      const payment = await this.findPaymentForUpdate(paymentId)
      if (
        !payment ||
        payment.donations.length === 0 ||
        payment.provider !== PaymentProvider.irispay ||
        payment.status !== PaymentStatus.succeeded
      ) {
        return payment?.status
      }

      const donation = payment.donations[0]
      const campaign = donation.targetVault.campaign
      const irisResult = await this.fetchIrisStatus(paymentId, payment.extPaymentIntentId)

      if (this.mapStatusToPaymentStatus(irisResult.status) !== PaymentStatus.declined) {
        return payment.status
      }

      let reversed: boolean
      try {
        reversed = await this.prismaService.$transaction(async (tx) => {
          // Conditional write: only the caller that still sees `succeeded`
          // reverses it, so the vault can never be decremented twice.
          const { count } = await tx.payment.updateMany({
            where: { id: payment.id, status: PaymentStatus.succeeded },
            data: { status: PaymentStatus.declined },
          })
          if (count !== 1) return false
          await this.vaultService.decrementVaultAmount(donation.targetVaultId, payment.amount, tx)
          return true
        })
      } catch (error) {
        Logger.error(
          `Failed to reverse late-rejected IRIS payment paymentId=${paymentId}; manual action required: ${error}`,
        )
        throw error
      }

      if (!reversed) {
        return PaymentStatus.declined
      }

      Logger.error(
        `IRIS payment rejected by the bank after it was counted as succeeded: paymentId=${paymentId} amount=${payment.amount} vault=${donation.targetVaultId} reason=${irisResult.reasonForFail}`,
      )

      await this.storeIrisMetadata(
        donation.id,
        irisResult,
        donation.metadata,
        this.extractIrisMetadata(donation.metadata)?.confirmedAt,
      )

      await this.notifyPaymentFailed({
        paymentId: payment.id,
        donationId: donation.id,
        hookHash: payment.extPaymentIntentId,
        amount: payment.amount,
        currency: campaign.currency,
        campaignName: campaign.title,
        campaignCompleted: campaign.state === CampaignState.complete,
        billingName: payment.billingName,
        billingEmail: payment.billingEmail,
        reason: irisResult.reasonForFail,
        lateReversal: true,
      })

      return PaymentStatus.declined
    })
  }

  private async fetchIrisStatus(paymentId: string, hookHash: string): Promise<IrisHookHash> {
    let irisResult: IrisHookHash
    try {
      irisResult = await this.verifyPayment({ hookHash })
    } catch (error) {
      Logger.warn(`IRIS verifyPayment failed for paymentId=${paymentId}: ${error}`)
      throw new ServiceUnavailableException('iris_unavailable')
    }

    if (!irisResult) {
      throw new ServiceUnavailableException('iris_unavailable')
    }
    return irisResult
  }

  private hasSettled(confirmedAt: string | undefined): boolean {
    if (!confirmedAt) return false
    const confirmedMs = Date.parse(confirmedAt)
    if (Number.isNaN(confirmedMs)) return false
    return Date.now() - confirmedMs >= this.settleMinutes * 60 * 1000
  }

  private async notifyPaymentFailed(info: {
    paymentId: string
    donationId: string
    hookHash: string
    amount: number
    currency: string
    campaignName: string
    campaignCompleted: boolean
    billingName: string | null
    billingEmail: string | null
    reason?: string
    lateReversal: boolean
  }): Promise<void> {
    const amount = (info.amount / 100).toFixed(2)
    const currency = info.currency.toUpperCase()
    const reason = info.reason || undefined

    if (info.billingEmail) {
      try {
        const mail = new IrisPaymentFailedEmailDto({
          campaignName: info.campaignName,
          amount,
          currency,
          reason,
        })
        await this.emailService.sendFromTemplate(
          mail,
          { to: [info.billingEmail] },
          // Transactional: the donor must learn the payment failed even if they unsubscribed
          { bypassUnsubscribeManagement: { enable: true } },
        )
      } catch (error) {
        Logger.error(
          `Failed to email donor about rejected IRIS payment paymentId=${info.paymentId}: ${error}`,
        )
      }
    } else {
      Logger.warn(`Rejected IRIS payment paymentId=${info.paymentId} has no billing email`)
    }

    const billingAdminEmail = this.config.get<string>('mail.billingAdminEmail', '')
    if (!billingAdminEmail) {
      Logger.warn('BILLING_ADMIN_MAIL is not set; skipping admin alert for rejected IRIS payment')
      return
    }
    try {
      const mail = new IrisPaymentFailedInternalEmailDto({
        campaignName: info.campaignName,
        amount,
        currency,
        reason,
        paymentId: info.paymentId,
        donationId: info.donationId,
        hookHash: info.hookHash,
        billingName: info.billingName ?? undefined,
        billingEmail: info.billingEmail ?? undefined,
        lateReversal: info.lateReversal,
        campaignCompleted: info.campaignCompleted,
      })
      await this.emailService.sendFromTemplate(mail, { to: [billingAdminEmail] })
    } catch (error) {
      Logger.error(
        `Failed to email billing admin about rejected IRIS payment paymentId=${info.paymentId}: ${error}`,
      )
    }
  }

  private extractIrisMetadata(
    metadata: { extraData: Prisma.JsonValue } | null,
  ): IrisDonationMetadata | undefined {
    const extra = metadata?.extraData as { iris?: IrisDonationMetadata } | null | undefined
    return extra?.iris
  }

  private async storeIrisMetadata(
    donationId: string,
    irisResult: IrisHookHash,
    existing: { extraData: Prisma.JsonValue } | null,
    confirmedAt: string | undefined,
  ): Promise<void> {
    const iris: IrisDonationMetadata = {
      payerName: irisResult.payerName,
      payerIban: irisResult.payerIban,
      payerBank: irisResult.payerBank,
      payeeName: irisResult.payeeName,
      payeeIban: irisResult.payeeIban,
      payeeBank: irisResult.payeeBank,
      reasonForFail: irisResult.reasonForFail,
      irisTransactionId: irisResult.id,
      verifiedAt: new Date().toISOString(),
      confirmedAt,
    }
    const existingExtra =
      existing?.extraData &&
      typeof existing.extraData === 'object' &&
      !Array.isArray(existing.extraData)
        ? (existing.extraData as Prisma.JsonObject)
        : {}
    const extraData = { ...existingExtra, iris } as unknown as Prisma.InputJsonValue

    try {
      await this.prismaService.donationMetadata.upsert({
        where: { donationId },
        update: { extraData },
        create: { donationId, extraData },
      })
    } catch (error) {
      Logger.warn(`Failed to persist IRIS metadata for donation=${donationId}: ${error}`)
    }
  }

  parseIrisSum(sum: string): number {
    if (sum === undefined || sum === null) {
      throw new Error(`Invalid IRIS sum: ${sum}`)
    }
    const normalized = String(sum).trim().replace(',', '.')
    if (normalized === '' || !/^\d+(\.\d+)?$/.test(normalized)) {
      throw new Error(`Invalid IRIS sum: "${sum}"`)
    }
    const asFloat = parseFloat(normalized)
    if (Number.isNaN(asFloat) || asFloat < 0) {
      throw new Error(`Invalid IRIS sum: "${sum}"`)
    }
    return Math.round(asFloat * 100)
  }

  async finishPaymentSession(finishPaymentDto: FinishPaymentDto): Promise<string | undefined> {
    Logger.debug('Finishing payment session', {
      hookHash: finishPaymentDto.hookHash,
      status: finishPaymentDto.status,
      campaignId: finishPaymentDto.metadata.campaignId,
    })

    // Get the campaign
    const campaign = await this.campaignService.getCampaignById(
      finishPaymentDto.metadata.campaignId,
    )
    if (!campaign) {
      throw new Error(`Campaign not found: ${finishPaymentDto.metadata.campaignId}`)
    }

    // Transform the finish payment DTO to PaymentData structure
    const paymentData: PaymentData = {
      paymentIntentId: finishPaymentDto.hookHash,
      netAmount: finishPaymentDto.amount,
      chargedAmount: finishPaymentDto.amount,
      currency: campaign.currency.toLowerCase(),
      paymentProvider: PaymentProvider.irispay,
      billingName: finishPaymentDto.billingName,
      billingEmail: finishPaymentDto.billingEmail,
      personId:
        finishPaymentDto.metadata.isAnonymous === 'false' && finishPaymentDto.metadata.personId
          ? finishPaymentDto.metadata.personId
          : undefined,
      type: finishPaymentDto.metadata.type,
    }

    // Map status string to PaymentStatus enum
    const paymentStatus = this.mapStatusToPaymentStatus(finishPaymentDto.status)

    // Call donationService.updateDonationPayment
    const updated = await this.donationsService.updateDonationPayment(
      campaign,
      paymentData,
      paymentStatus,
    )
    return updated?.id
  }

  mapStatusToPaymentStatus(status: string): PaymentStatus {
    switch (status.toUpperCase()) {
      case 'CONFIRMED':
        // Not final yet: the payer's bank can still reject a CONFIRMED payment.
        // finalizePayment promotes it to succeeded once it has stayed CONFIRMED
        // for iris.settleMinutes.
        return PaymentStatus.pending_approval
      case 'FAILED':
        return PaymentStatus.declined
      case 'WAITING':
        return PaymentStatus.waiting
      default:
        Logger.warn(`Unknown payment status: ${status}, defaulting to waiting`)
        return PaymentStatus.waiting
    }
  }

  remove(id: number) {
    return `This action removes a #${id} irisPay`
  }
}
