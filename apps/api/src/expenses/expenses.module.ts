import { Module } from '@nestjs/common'
import { ExpensesService } from './expenses.service'
import { ExpensesController } from './expenses.controller'
import { S3Service } from '../s3/s3.service'
import { PrismaModule } from '../prisma/prisma.module'
import { ConfigModule } from '@nestjs/config'
import { EmailService } from '../email/email.service'
import { TemplateService } from '../email/template.service'

@Module({
  imports: [PrismaModule, ConfigModule],
  controllers: [ExpensesController],
  providers: [ExpensesService, S3Service, EmailService, TemplateService],
})
export class ExpensesModule {}
