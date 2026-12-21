import { Test, TestingModule } from '@nestjs/testing'
import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common'
import { ExpensesController } from './expenses.controller'
import { ExpensesService } from './expenses.service'
import { MockPrismaService, prismaMock } from '../prisma/prisma-client.mock'
import { ExpenseStatus, ExpenseType, Currency, Person, Campaign } from '@prisma/client'
import { mockReset } from 'jest-mock-extended'
import { CreateExpenseDto } from './dto/create-expense.dto'
import { UpdateExpenseDto } from './dto/update-expense.dto'
import { S3Service } from '../s3/s3.service'
import { KeycloakTokenParsed } from '../auth/keycloak'
import { ConfigModule } from '@nestjs/config'
import { EmailService } from '../email/email.service'
import { TemplateService } from '../email/template.service'
import { ExpenseCreatedEmailDto } from '../email/template.interface'
import { RealmViewSupporters } from '@podkrepi-bg/podkrepi-types'

const adminUser = {
  sub: '00000000-0000-0000-0000-000000000099',
  realm_access: { roles: [RealmViewSupporters.role.split(':').pop()] },
} as KeycloakTokenParsed

const mockData = [
  {
    id: '00000000-0000-0000-0000-000000000001',
    status: ExpenseStatus.pending,
    type: ExpenseType.administrative,
    currency: Currency.BGN,
    amount: 150,
    description: 'noreason',
    vaultId: '00000000-0000-0000-0000-000000000016',
    documentId: '00000000-0000-0000-0000-000000000013',
    approvedBy: null,
    deleted: false,
    approvedById: '00000000-0000-0000-0000-000000000012',
    createdAt: new Date('2022-04-2T09:12:13.511Z'),
    updatedAt: new Date('2022-04-2T09:12:13.511Z'),
    spentAt: new Date('2022-06-02T09:00:00.511Z'),
  },
]

const emailServiceMock = { sendFromTemplate: jest.fn().mockResolvedValue(undefined) }

describe('ExpensesController', () => {
  let controller: ExpensesController
  let service: ExpensesService

  beforeEach(async () => {
    prismaMock.expense.findMany.mockResolvedValue(mockData)

    const module: TestingModule = await Test.createTestingModule({
      imports: [ConfigModule],
      controllers: [ExpensesController],
      providers: [
        MockPrismaService,
        ExpensesService,
        S3Service,
        TemplateService,
        { provide: EmailService, useValue: emailServiceMock },
      ],
    }).compile()

    controller = module.get<ExpensesController>(ExpensesController)
    service = module.get<ExpensesService>(ExpensesService)
  }) >
    // Reset the mock after each test
    afterEach(() => {
      mockReset(prismaMock)
      emailServiceMock.sendFromTemplate.mockClear()
      jest.restoreAllMocks()
    })

  it('should be defined', () => {
    expect(controller).toBeDefined()
  })

  describe('create and update data', () => {
    it('should create an expense', async () => {
      const expense = mockData[0]
      const vault = {
        id: '00000000-0000-0000-0000-000000000016',
        name: 'vault1',
        currency: Currency.BGN,
        campaignId: '123',
        createdAt: new Date(),
        updatedAt: new Date(),
        amount: 200,
        blockedAmount: 0,
      }

      const person = { id: '00000000-0000-0000-0000-000000000013' }

      const campaign = {}
      const user = { sub: '00000000-0000-0000-0000-000000000013' }

      prismaMock.person.findFirst.mockResolvedValue(person as Person)
      prismaMock.campaign.findFirst.mockResolvedValue(campaign as Campaign)
      prismaMock.expense.create.mockResolvedValue(expense)
      prismaMock.vault.update.mockResolvedValue(vault)
      prismaMock.vault.findFirst.mockResolvedValue(vault)
      prismaMock.$transaction.mockResolvedValue([expense, vault])

      const createDto: CreateExpenseDto = { ...expense }

      const result = await controller.create(user as KeycloakTokenParsed, createDto)

      expect(result).toEqual(expense)
      expect(prismaMock.expense.create).toHaveBeenCalledWith({ data: createDto })
    })

    it('should not create an expense with insufficient balance', async () => {
      const expense = mockData[0]
      const vault = {
        id: '00000000-0000-0000-0000-000000000016',
        name: 'vault1',
        currency: Currency.BGN,
        campaignId: '123',
        createdAt: new Date(),
        updatedAt: new Date(),
        amount: 200,
        blockedAmount: 100,
      }
      prismaMock.expense.create.mockResolvedValue(expense)
      prismaMock.vault.update.mockResolvedValue(vault)
      prismaMock.vault.findFirst.mockResolvedValue(vault)
      prismaMock.$transaction.mockResolvedValue([expense, vault])

      // TODO: currently we don't have such logic
      // in the future if we need to validate the balance then we need to add this to the test
      // const createDto: CreateExpenseDto = { ...expense }
      // await expect(controller.create(createDto, [])).rejects.toThrow()
      expect(prismaMock.expense.create).not.toHaveBeenCalled()
      expect(prismaMock.vault.update).not.toHaveBeenCalled()
    })

    it('should update an expense, when it is approved', async () => {
      const expense = mockData[0]

      const vault = {
        id: '00000000-0000-0000-0000-000000000016',
        name: 'vault1',
        currency: Currency.BGN,
        campaignId: '00000000-0000-0000-0000-000000000015',
        createdAt: new Date(),
        updatedAt: new Date(),
        amount: 1000,
        blockedAmount: 350,
      }

      const person = {
        id: '00000000-0000-0000-0000-000000000013',
      }

      const campaign = {}

      prismaMock.person.findFirst.mockResolvedValue(person as Person)
      prismaMock.campaign.findFirst.mockResolvedValue(campaign as Campaign)
      prismaMock.expense.findFirst.mockResolvedValue(expense)
      prismaMock.vault.findFirstOrThrow.mockResolvedValue(vault)
      prismaMock.expense.findFirstOrThrow.mockResolvedValue(expense)
      prismaMock.vault.update.mockResolvedValue(vault)
      prismaMock.expense.update.mockResolvedValue(expense)
      prismaMock.$transaction.mockResolvedValue([expense, vault])

      const updateDto: UpdateExpenseDto = {
        ...expense,
        status: ExpenseStatus.approved,
        vaultId: vault.id,
      }

      // act - only admins may approve
      const result = await controller.update(adminUser, expense.id, updateDto)

      // assert
      expect(result).toEqual(expense)
      expect(prismaMock.expense.update).toHaveBeenCalledWith({
        where: { id: expense.id },
        data: updateDto,
      })
      expect(prismaMock.vault.update).toHaveBeenCalledWith({
        where: { id: '00000000-0000-0000-0000-000000000016' },
        data: {
          blockedAmount: { decrement: 150 },
          amount: { decrement: 150 },
        },
      })
    })

    it('should raise an exception, since the user is not authorized', async () => {
      const expense = mockData[0]

      const vault = {
        id: '00000000-0000-0000-0000-000000000016',
        name: 'vault1',
        currency: Currency.BGN,
        campaignId: '00000000-0000-0000-0000-000000000015',
        createdAt: new Date(),
        updatedAt: new Date(),
        amount: 1000,
        blockedAmount: 350,
      }
      const user = {
        sub: '00000000-0000-0000-0000-000000000012',
      }

      prismaMock.expense.findFirst.mockResolvedValue(expense)
      prismaMock.vault.findFirstOrThrow.mockResolvedValue(vault)
      prismaMock.expense.findFirstOrThrow.mockResolvedValue(expense)
      prismaMock.vault.update.mockResolvedValue(vault)
      prismaMock.expense.update.mockResolvedValue(expense)
      prismaMock.$transaction.mockResolvedValue([expense, vault])

      const updateDto: UpdateExpenseDto = {
        ...expense,
        status: ExpenseStatus.approved,
        vaultId: vault.id,
      }

      await expect(
        controller.update(user as KeycloakTokenParsed, expense.id, updateDto),
      ).rejects.toThrow()
      //expect an exception
      expect(prismaMock.expense.update).not.toHaveBeenCalled()
    })

    it('should not update a withdrawal, when it is already approved/cancelled', async () => {
      const approvedExpense = {
        ...mockData[0],
        status: ExpenseStatus.approved,
      }
      const cancelledExpense = {
        ...mockData[0],
        status: ExpenseStatus.canceled,
      }
      const vault = {
        id: '00000000-0000-0000-0000-000000000016',
        name: 'vault1',
        currency: Currency.BGN,
        campaignId: '00000000-0000-0000-0000-000000000015',
        createdAt: new Date(),
        updatedAt: new Date(),
        amount: 1000,
        blockedAmount: 350,
      }

      prismaMock.expense.findFirst.mockResolvedValue(approvedExpense)
      prismaMock.vault.findFirstOrThrow.mockResolvedValue(vault)
      prismaMock.expense.findFirstOrThrow.mockResolvedValueOnce(approvedExpense)
      prismaMock.expense.findFirstOrThrow.mockResolvedValueOnce(cancelledExpense)

      const updateDto: UpdateExpenseDto = {
        ...approvedExpense,
        status: ExpenseStatus.approved,
        vaultId: vault.id,
      }

      // assert
      await expect(controller.update(adminUser, approvedExpense.id, updateDto)).rejects.toThrow(
        'already been finilized',
      )
      await expect(controller.update(adminUser, cancelledExpense.id, updateDto)).rejects.toThrow(
        'already been finilized',
      )
      expect(prismaMock.expense.update).not.toHaveBeenCalled()
      expect(prismaMock.vault.update).not.toHaveBeenCalled()
    })

    it('should not update an expense, when its vault is being changed', async () => {
      const expense = mockData[0]

      const vault = {
        id: '00000000-0000-0000-0000-000000000016',
        name: 'vault1',
        currency: Currency.BGN,
        campaignId: '00000000-0000-0000-0000-000000000015',
        createdAt: new Date(),
        updatedAt: new Date(),
        amount: 1000,
        blockedAmount: 350,
      }
      prismaMock.expense.findFirst.mockResolvedValue(expense)
      prismaMock.vault.findFirstOrThrow.mockResolvedValue(vault)
      prismaMock.expense.findFirstOrThrow.mockResolvedValueOnce(expense)

      const updateDto: UpdateExpenseDto = {
        ...expense,
        status: ExpenseStatus.approved,
        vaultId: '00000000-0000-0000-0000-000000000020',
      }

      // assert
      await expect(controller.update(adminUser, expense.id, updateDto)).rejects.toThrow(
        'Vault or amount cannot be changed',
      )
      expect(prismaMock.expense.update).not.toHaveBeenCalled()
      expect(prismaMock.vault.update).not.toHaveBeenCalled()
    })
  })

  describe('authorization', () => {
    const organizer = { sub: '00000000-0000-0000-0000-000000000013' } as KeycloakTokenParsed
    const organizerPerson = { id: '00000000-0000-0000-0000-000000000014' } as Person
    const expense = { ...mockData[0], approvedById: null }
    const createDto: CreateExpenseDto = {
      type: expense.type,
      currency: expense.currency,
      amount: expense.amount,
      status: expense.status,
      description: expense.description,
      vaultId: expense.vaultId,
    }

    const asOwner = () => {
      prismaMock.person.findFirst.mockResolvedValue(organizerPerson)
      prismaMock.campaign.findFirst.mockResolvedValue({ id: 'c1' } as Campaign)
    }
    const asNonOwner = () => {
      prismaMock.person.findFirst.mockResolvedValue(organizerPerson)
      prismaMock.campaign.findFirst.mockResolvedValue(null)
    }

    it('checks that the vault belongs to a campaign organized by the user', async () => {
      asNonOwner()
      await expect(
        controller.create(organizer, { ...createDto, vaultId: 'other-vault' }),
      ).rejects.toThrow(UnauthorizedException)

      expect(prismaMock.campaign.findFirst).toHaveBeenCalledWith({
        where: {
          organizer: { personId: organizerPerson.id },
          vaults: { some: { id: 'other-vault' } },
        },
        select: { id: true },
      })
      expect(prismaMock.expense.create).not.toHaveBeenCalled()
    })

    it('forces pending status and strips approver when an organizer creates an expense', async () => {
      asOwner()
      prismaMock.expense.create.mockResolvedValue(expense)
      prismaMock.$transaction.mockResolvedValue([expense])

      await controller.create(organizer, {
        ...createDto,
        status: ExpenseStatus.approved,
        approvedById: organizerPerson.id,
      })

      const data = prismaMock.expense.create.mock.calls[0][0].data
      expect(data.status).toBe(ExpenseStatus.pending)
      expect(data.approvedById).toBeUndefined()
    })

    it('ignores status/approver changes from an organizer on update', async () => {
      asOwner()
      prismaMock.expense.findFirst.mockResolvedValue(expense)
      prismaMock.expense.findFirstOrThrow.mockResolvedValue(expense)
      prismaMock.vault.findFirstOrThrow.mockResolvedValue({ id: expense.vaultId } as never)
      prismaMock.$transaction.mockResolvedValue([expense])

      await controller.update(organizer, expense.id, {
        vaultId: expense.vaultId,
        description: 'updated',
        status: ExpenseStatus.approved,
        approvedById: organizerPerson.id,
      })

      const data = prismaMock.expense.update.mock.calls[0][0].data
      expect(data).toEqual({ vaultId: expense.vaultId, description: 'updated' })
      expect(prismaMock.vault.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ amount: expect.anything() }) }),
      )
    })

    it('checks ownership against the stored vault, not the one in the request body', async () => {
      prismaMock.person.findFirst.mockResolvedValue(organizerPerson)
      prismaMock.campaign.findFirst.mockResolvedValue(null)
      prismaMock.expense.findFirst.mockResolvedValue(expense)

      await expect(
        controller.update(organizer, expense.id, { vaultId: 'my-own-vault' }),
      ).rejects.toThrow(UnauthorizedException)
      expect(prismaMock.campaign.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ vaults: { some: { id: expense.vaultId } } }),
        }),
      )
    })

    it('does not let a non-owner delete an expense', async () => {
      asNonOwner()
      prismaMock.expense.findFirst.mockResolvedValue(expense)

      await expect(controller.remove(organizer, expense.id)).rejects.toThrow(UnauthorizedException)
      expect(prismaMock.expense.delete).not.toHaveBeenCalled()
    })

    it('lets the owner delete a pending expense', async () => {
      asOwner()
      prismaMock.expense.findFirst.mockResolvedValue(expense)

      await controller.remove(organizer, expense.id)
      expect(prismaMock.expense.delete).toHaveBeenCalledWith({ where: { id: expense.id } })
    })

    it('does not let the owner delete an approved expense, but lets an admin', async () => {
      asOwner()
      prismaMock.expense.findFirst.mockResolvedValue({ ...expense, status: ExpenseStatus.approved })

      await expect(controller.remove(organizer, expense.id)).rejects.toThrow(ForbiddenException)
      expect(prismaMock.expense.delete).not.toHaveBeenCalled()

      await controller.remove(adminUser, expense.id)
      expect(prismaMock.expense.delete).toHaveBeenCalledWith({ where: { id: expense.id } })
    })

    it('returns 404 when deleting a missing expense', async () => {
      prismaMock.expense.findFirst.mockResolvedValue(null)
      await expect(controller.remove(organizer, 'missing')).rejects.toThrow(NotFoundException)
    })

    it('does not let a non-owner upload files to an expense', async () => {
      asNonOwner()
      prismaMock.expense.findFirst.mockResolvedValue(expense)

      await expect(controller.uploadFiles(expense.id, [], organizer)).rejects.toThrow(
        UnauthorizedException,
      )
      expect(prismaMock.expenseFile.create).not.toHaveBeenCalled()
    })

    it('does not let a non-owner delete an expense file', async () => {
      asNonOwner()
      prismaMock.expenseFile.findFirst.mockResolvedValue({ expenseId: expense.id } as never)
      prismaMock.expense.findFirst.mockResolvedValue(expense)

      await expect(controller.removeFile(organizer, 'file-1')).rejects.toThrow(
        UnauthorizedException,
      )
      expect(prismaMock.expenseFile.delete).not.toHaveBeenCalled()
    })
  })

  describe('new expense notification', () => {
    const expense = mockData[0]
    const createDto = { ...expense } as CreateExpenseDto
    const organizer = { sub: '00000000-0000-0000-0000-000000000013' } as KeycloakTokenParsed

    beforeEach(() => {
      prismaMock.person.findFirst.mockResolvedValue({ id: 'p1' } as Person)
      prismaMock.campaign.findFirst.mockResolvedValue({ id: 'c1' } as Campaign)
      prismaMock.expense.create.mockResolvedValue(expense)
      prismaMock.$transaction.mockResolvedValue([expense])
    })

    it('notifies admins when an organizer creates an expense', async () => {
      const notify = jest.spyOn(service, 'notifyAdminsForNewExpense').mockResolvedValue()

      await controller.create(organizer, createDto)

      expect(notify).toHaveBeenCalledWith(expense)
    })

    it('does not notify when an admin creates an expense', async () => {
      const notify = jest.spyOn(service, 'notifyAdminsForNewExpense').mockResolvedValue()

      await controller.create(adminUser, createDto)

      expect(notify).not.toHaveBeenCalled()
    })

    it('still returns the expense when sending the notification fails', async () => {
      jest.spyOn(service, 'notifyAdminsForNewExpense').mockRejectedValue(new Error('sendgrid down'))

      await expect(controller.create(organizer, createDto)).resolves.toEqual(expense)
    })

    it('sends the expense-created email with campaign and expense details', async () => {
      jest.spyOn(service['configService'], 'get').mockImplementation(
        (key: string) =>
          ({
            'mail.billingAdminEmail': 'billing@example.com',
            APP_ENV: 'production',
            APP_URL: 'https://podkrepi.bg',
          }[key]),
      )
      prismaMock.vault.findFirst.mockResolvedValue({
        campaign: { title: 'Campaign title', slug: 'campaign-slug' },
      } as never)

      await service.notifyAdminsForNewExpense(expense)

      expect(emailServiceMock.sendFromTemplate).toHaveBeenCalledTimes(1)
      const [mail, recipient] = emailServiceMock.sendFromTemplate.mock.calls[0]
      expect(mail).toBeInstanceOf(ExpenseCreatedEmailDto)
      expect(mail.context).toEqual({
        campaignName: 'Campaign title',
        campaignLink: 'https://podkrepi.bg/campaigns/campaign-slug',
        expenseLink: `https://podkrepi.bg/admin/expenses/${expense.id}`,
        expenseType: expense.type,
        amount: '1.50',
        currency: expense.currency,
        description: expense.description,
      })
      expect(recipient).toEqual({ to: ['billing@example.com'] })
    })

    it('skips the email when no billing admin address is configured', async () => {
      jest.spyOn(service['configService'], 'get').mockReturnValue('')

      await service.notifyAdminsForNewExpense(expense)

      expect(emailServiceMock.sendFromTemplate).not.toHaveBeenCalled()
    })
  })
})
