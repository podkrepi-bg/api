import { SeverityLevel } from '@sentry/node'

/**
 * Be sure to add `process.env` vars in validation schema at ./validation.config.ts
 */
export default () => ({
  keycloak: {
    serverUrl: process.env.KEYCLOAK_URL,
    realm: process.env.KEYCLOAK_REALM,
    clientId: process.env.KEYCLOAK_CLIENT_ID,
    secret: process.env.KEYCLOAK_SECRET,
  },
  sentry: {
    dsn: process.env.SENTRY_DSN,
    environment: process.env.APP_ENV,
    debug: false,
    enabled: process.env.APP_ENV !== 'development',
    logLevels: ['error', 'warn'] as SeverityLevel[],
    tracesSampleRate: 1.0,
  },
  sendgrid: {
    apiKey: process.env.SENDGRID_API_KEY,
    sender: process.env.SENDGRID_SENDER_EMAIL,
    internalNotificationsEmail: process.env.SENDGRID_INTERNAL_EMAIL,
    contactsUrl: process.env.SENDGRID_CONTACTS_URL,
    marketingListId: process.env.MARKETING_LIST_ID,
    sendNotifications: process.env.SEND_MARKETING_NOTIFICATIONS,
  },
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  },
  paypal: {
    apiUrl: process.env.PAYPAL_URL,
    clientId: process.env.PAYPAL_CLIENT_ID,
    clientSecret: process.env.PAYPAL_CLIENT_SECRET,
    webhookId: process.env.PAYPAL_WEBHOOK_ID,
  },
  iris: {
    agentHash: process.env.IRIS_AGENT_HASH,
    userHash: process.env.IRIS_USER_HASH,
    bankBIC: process.env.BANK_BIC,
    platformIBAN: process.env.PLATFORM_IBAN,
    apiUrl: process.env.IRIS_API_URL,
    getConsentEndPoint: process.env.IRIS_API_URL + '/consent',
    checkConsentEndPoint: process.env.IRIS_API_URL + '/consents/{ibanID}',
    banksEndPoint: process.env.IRIS_API_URL + '/banks?country=bulgaria',
    ibansEndPoint: process.env.IRIS_API_URL + '/ibans',
    transactionsEndPoint: process.env.IRIS_API_URL + '/transactions',
    paymentSessionSecret: process.env.PAYMENT_SESSION_SECRET,
    irisWebhookSecret: process.env.IRIS_WEBHOOK_SECRET,
    // How long IRIS must keep reporting CONFIRMED before we treat a payment as settled
    settleMinutes: Number(process.env.IRIS_SETTLE_MINUTES ?? 5),
    // How long after settling we keep re-checking a payment for a late bank rejection (0 disables)
    lateCheckHours: Number(process.env.IRIS_LATE_CHECK_HOURS ?? 24),
  },
  mail: {
    billingAdminEmail: process.env.BILLING_ADMIN_MAIL,
    campaignAdminEmail: process.env.CAMPAIGN_ADMIN_MAIL,
    corporateDonorsEmail: process.env.CORPORATE_DONORS_EMAIL,
    campaignCoordinatorEmail: process.env.CAMPAIGN_COORDINATOR_EMAIL,
  },
  tasks: {
    import_transactions: { interval: process.env.IMPORT_TRX_TASK_INTERVAL_MINUTES },
    payment_sessions_purge: { cron: process.env.PAYMENT_SESSIONS_PURGE_CRON },
  },
})
