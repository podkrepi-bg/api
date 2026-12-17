import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Delete,
  Patch,
  Response,
  StreamableFile,
  NotFoundException,
  UnauthorizedException,
  ForbiddenException,
  Logger,
} from '@nestjs/common'
import { ExpenseStatus } from '@prisma/client'

import { AuthenticatedUser, Public, RoleMatchingMode, Roles } from 'nest-keycloak-connect'
import { RealmViewSupporters, ViewSupporters } from '@podkrepi-bg/podkrepi-types'
import { isAdmin, KeycloakTokenParsed } from '../auth/keycloak'
import { ExpensesService } from './expenses.service'
import { CreateExpenseDto } from './dto/create-expense.dto'
import { UpdateExpenseDto } from './dto/update-expense.dto'
import { ApiTags } from '@nestjs/swagger'
import { UseInterceptors } from '@nestjs/common'
import { UploadedFiles } from '../common/uploaded-file.decorator'
import { FilesInterceptor } from '@nestjs/platform-express'
import { validateFileType } from '../common/files'

@ApiTags('expenses')
@Controller('expenses')
export class ExpensesController {
  constructor(private readonly expensesService: ExpensesService) {}

  @Get('list')
  @Roles({
    roles: [RealmViewSupporters.role, ViewSupporters.role],
    mode: RoleMatchingMode.ANY,
  })
  async findAll() {
    return await this.expensesService.listExpenses()
  }

  @Post('create-expense')
  async create(
    @AuthenticatedUser() user: KeycloakTokenParsed,
    @Body() createExpenseDto: CreateExpenseDto,
  ) {
    await this.verifyCampaignOwnership(user, createExpenseDto.vaultId)

    // Only admins may create already-approved expenses or set the approver
    if (!isAdmin(user)) {
      createExpenseDto.status = ExpenseStatus.pending
      delete createExpenseDto.approvedById
    }

    const expense = await this.expensesService.createExpense(createExpenseDto)

    // Expenses created by organizers need admin approval - notify in the background
    if (!isAdmin(user)) {
      this.expensesService
        .notifyAdminsForNewExpense(expense)
        .catch((e) => Logger.warn('Failed to send new expense notification: ' + e))
    }

    return expense
  }

  @Public()
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.expensesService.findOne(id)
  }

  @Patch(':id')
  async update(
    @AuthenticatedUser() user: KeycloakTokenParsed,
    @Param('id') id: string,
    @Body() data: UpdateExpenseDto,
  ) {
    // Check ownership against the vault the expense actually belongs to, not the one in the body
    await this.verifyExpenseOwnership(user, id)

    // Only admins may change the status (approve/cancel) or set the approver
    if (!isAdmin(user)) {
      delete data.status
      delete data.approvedById
    }

    return this.expensesService.update(id, data)
  }

  @Delete(':id')
  async remove(@AuthenticatedUser() user: KeycloakTokenParsed, @Param('id') id: string) {
    const expense = await this.verifyExpenseOwnership(user, id)

    // Finalized expenses already moved money in the vault - only admins may delete them
    if (!isAdmin(user) && expense.status !== ExpenseStatus.pending) {
      throw new ForbiddenException('Only pending expenses can be deleted.')
    }

    return this.expensesService.remove(id)
  }

  @Post(':expenseId/files')
  @UseInterceptors(
    FilesInterceptor('file', 5, {
      limits: { fileSize: 1024 * 1024 * 30 }, //limit uploaded files to 5 at once and 30MB each
      fileFilter: (_req: Request, file, cb) => {
        try {
          // decode the name from base64
          file.filename = Buffer.from(file.originalname, 'base64').toString('utf-8')
        } catch {
          Logger.error('Error decoding filename from base64: ', file.originalname)
        }

        validateFileType(file, cb)
      },
    }),
  )
  async uploadFiles(
    @Param('expenseId') expenseId: string,
    @UploadedFiles() files: Express.Multer.File[],
    @AuthenticatedUser() user: KeycloakTokenParsed,
  ) {
    await this.verifyExpenseOwnership(user, expenseId)
    const uploaderId = await this.expensesService.findUploaderId(user.sub)

    return this.expensesService.uploadFiles(expenseId, files, uploaderId)
  }

  @Get(':id/files')
  @Public()
  getUploadedFiles(@Param('id') id: string) {
    return this.expensesService.listUploadedFiles(id)
  }

  @Get('download-file/:fileId')
  @Public()
  async downloadFile(
    @Param('fileId') fileId: string,
    @Response({ passthrough: true }) res,
  ): Promise<StreamableFile> {
    const file = await this.expensesService.downloadFile(fileId)
    res.set({
      'Content-Type': file.mimetype,
      'Content-Disposition': 'inline; filename="' + file.filename + '"',
    })
    return new StreamableFile(file.stream)
  }

  @Delete('file/:fileId')
  async removeFile(
    @AuthenticatedUser() user: KeycloakTokenParsed,
    @Param('fileId') fileId: string,
  ) {
    const expenseId = await this.expensesService.findExpenseIdByFileId(fileId)
    await this.verifyExpenseOwnership(user, expenseId)

    return this.expensesService.removeFile(fileId)
  }

  /**
   * Loads the expense and verifies the user is an admin or the organizer
   * of the campaign that owns the expense's vault.
   */
  private async verifyExpenseOwnership(user: KeycloakTokenParsed, expenseId: string) {
    const expense = await this.expensesService.findExpenseOrThrow(expenseId)
    await this.verifyCampaignOwnership(user, expense.vaultId)
    return expense
  }

  private async verifyCampaignOwnership(user: KeycloakTokenParsed, vaultId: string) {
    if (!user || !user.sub) {
      throw new NotFoundException('User not found')
    }

    if (isAdmin(user)) {
      return
    }

    const isOwner = await this.expensesService.checkCampaignOwner(user.sub, vaultId)
    if (!isOwner) {
      throw new UnauthorizedException()
    }
  }
}
