import { Test, TestingModule } from '@nestjs/testing'
import { ConfigService } from '@nestjs/config'
import { PaymentProvider, PaymentStatus } from '@prisma/client'
import { PrismaService } from '../../prisma/prisma.service'
import { IrisPayService } from '../iris-pay.service'
import { IrisPaymentStatusTask } from './iris-payment-status.task'

describe('IrisPaymentStatusTask', () => {
  let task: IrisPaymentStatusTask
  let lateCheckHours: unknown

  const mockPrisma = { payment: { findMany: jest.fn() } }
  const mockIrisPayService = {
    finalizePayment: jest.fn(),
    recheckSettledPayment: jest.fn(),
  }
  const mockConfig = {
    get: jest.fn((key: string, fallback?: unknown) =>
      key === 'iris.lateCheckHours' ? lateCheckHours : fallback,
    ),
  }

  beforeEach(async () => {
    lateCheckHours = 24
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IrisPaymentStatusTask,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: IrisPayService, useValue: mockIrisPayService },
        { provide: ConfigService, useValue: mockConfig },
      ],
    }).compile()
    task = module.get(IrisPaymentStatusTask)
  })

  afterEach(() => jest.clearAllMocks())

  describe('checkPendingPayments', () => {
    it('finalizes every IRIS pending_approval payment', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([
        { id: 'p1', createdAt: new Date() },
        { id: 'p2', createdAt: new Date() },
      ])
      mockIrisPayService.finalizePayment.mockResolvedValue({ status: PaymentStatus.succeeded })

      await task.checkPendingPayments()

      expect(mockPrisma.payment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { provider: PaymentProvider.irispay, status: PaymentStatus.pending_approval },
        }),
      )
      expect(mockIrisPayService.finalizePayment).toHaveBeenCalledWith('p1')
      expect(mockIrisPayService.finalizePayment).toHaveBeenCalledWith('p2')
    })

    it('keeps going when one payment fails', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([
        { id: 'p1', createdAt: new Date() },
        { id: 'p2', createdAt: new Date() },
      ])
      mockIrisPayService.finalizePayment
        .mockRejectedValueOnce(new Error('iris down'))
        .mockResolvedValueOnce({ status: PaymentStatus.pending_approval })

      await expect(task.checkPendingPayments()).resolves.toBeUndefined()
      expect(mockIrisPayService.finalizePayment).toHaveBeenCalledTimes(2)
    })

    it('skips a run while the previous one is still going', async () => {
      let release: () => void = () => undefined
      mockPrisma.payment.findMany.mockResolvedValue([{ id: 'p1', createdAt: new Date() }])
      mockIrisPayService.finalizePayment.mockReturnValue(
        new Promise((resolve) => {
          release = () => resolve({ status: PaymentStatus.pending_approval })
        }),
      )

      const first = task.checkPendingPayments()
      await new Promise((r) => setImmediate(r))
      await task.checkPendingPayments()
      release()
      await first

      expect(mockPrisma.payment.findMany).toHaveBeenCalledTimes(1)
    })
  })

  describe('recheckSettledPayments', () => {
    it('re-checks IRIS payments that settled within lateCheckHours', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }])
      const before = Date.now()

      await task.recheckSettledPayments()

      const where = mockPrisma.payment.findMany.mock.calls[0][0].where
      expect(where.provider).toBe(PaymentProvider.irispay)
      expect(where.status).toBe(PaymentStatus.succeeded)
      const since = where.updatedAt.gte.getTime()
      expect(before - since).toBeGreaterThanOrEqual(24 * 60 * 60 * 1000 - 1000)
      expect(mockIrisPayService.recheckSettledPayment).toHaveBeenCalledWith('p1')
      expect(mockIrisPayService.recheckSettledPayment).toHaveBeenCalledWith('p2')
    })

    it('is disabled when lateCheckHours is 0', async () => {
      lateCheckHours = 0
      await task.recheckSettledPayments()
      expect(mockPrisma.payment.findMany).not.toHaveBeenCalled()
    })

    it('keeps going when one re-check fails', async () => {
      mockPrisma.payment.findMany.mockResolvedValue([{ id: 'p1' }, { id: 'p2' }])
      mockIrisPayService.recheckSettledPayment.mockRejectedValueOnce(new Error('iris down'))
      await expect(task.recheckSettledPayments()).resolves.toBeUndefined()
      expect(mockIrisPayService.recheckSettledPayment).toHaveBeenCalledTimes(2)
    })
  })
})
