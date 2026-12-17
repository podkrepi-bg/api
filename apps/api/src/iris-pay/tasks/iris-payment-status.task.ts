import { Injectable, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Cron, CronExpression } from '@nestjs/schedule'
import { PaymentProvider, PaymentStatus } from '@prisma/client'
import { PrismaService } from '../../prisma/prisma.service'
import { IrisPayService } from '../iris-pay.service'

// Log a warning when a payment has waited this long for the bank
const STUCK_PENDING_MS = 60 * 60 * 1000
const BATCH_SIZE = 100

/**
 * IRIS does not call our webhook again when a CONFIRMED payment is later
 * rejected by the payer's bank, so we poll:
 *
 * - every minute: payments in `pending_approval` (settle or decline them)
 * - every hour: payments that became `succeeded` within `iris.lateCheckHours`
 *   (reverse them if the bank rejected them late)
 *
 * Both jobs run on every API instance and read all their work from the
 * database, so nothing is lost on restart. IrisPayService serialises work on
 * the same payment with a per-payment lock, so the instances never apply a
 * status change, vault change or email twice.
 */
@Injectable()
export class IrisPaymentStatusTask {
  private checkingPending = false
  private recheckingSettled = false

  constructor(
    private readonly prisma: PrismaService,
    private readonly irisPayService: IrisPayService,
    private readonly config: ConfigService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'iris-check-pending-payments' })
  async checkPendingPayments(): Promise<void> {
    // A slow run (IRIS timing out) must not overlap with the next one on this instance
    if (this.checkingPending) return
    this.checkingPending = true
    try {
      const payments = await this.prisma.payment.findMany({
        where: { provider: PaymentProvider.irispay, status: PaymentStatus.pending_approval },
        select: { id: true, createdAt: true },
        orderBy: { createdAt: 'asc' },
        take: BATCH_SIZE,
      })

      for (const payment of payments) {
        try {
          const result = await this.irisPayService.finalizePayment(payment.id)
          if (
            result.status === PaymentStatus.pending_approval &&
            Date.now() - payment.createdAt.getTime() > STUCK_PENDING_MS
          ) {
            Logger.warn(
              `IRIS payment paymentId=${payment.id} has been pending_approval for over an hour`,
            )
          }
        } catch (error) {
          Logger.warn(`Checking pending IRIS payment paymentId=${payment.id} failed: ${error}`)
        }
      }
    } catch (error) {
      Logger.error('Checking pending IRIS payments failed', error)
    } finally {
      this.checkingPending = false
    }
  }

  @Cron(CronExpression.EVERY_HOUR, { name: 'iris-recheck-settled-payments' })
  async recheckSettledPayments(): Promise<void> {
    const lateCheckHours = Number(this.config.get<number>('iris.lateCheckHours', 24))
    if (!Number.isFinite(lateCheckHours) || lateCheckHours <= 0) return
    if (this.recheckingSettled) return
    this.recheckingSettled = true
    try {
      const since = new Date(Date.now() - lateCheckHours * 60 * 60 * 1000)
      // updatedAt is when the payment last changed, i.e. when it settled; a
      // later edit only extends the window, which is harmless.
      const payments = await this.prisma.payment.findMany({
        where: {
          provider: PaymentProvider.irispay,
          status: PaymentStatus.succeeded,
          updatedAt: { gte: since },
        },
        select: { id: true },
        orderBy: { updatedAt: 'asc' },
      })

      for (const payment of payments) {
        try {
          await this.irisPayService.recheckSettledPayment(payment.id)
        } catch (error) {
          Logger.warn(`Re-checking settled IRIS payment paymentId=${payment.id} failed: ${error}`)
        }
      }
    } catch (error) {
      Logger.error('Re-checking settled IRIS payments failed', error)
    } finally {
      this.recheckingSettled = false
    }
  }
}
