-- AlterTable
ALTER TABLE "integration_connections" ADD COLUMN     "apiBaseUrl" TEXT,
ADD COLUMN     "externalInstanceId" TEXT,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "partnerActionId" TEXT,
ADD COLUMN     "partnerActionSaltEnc" TEXT,
ADD COLUMN     "webhookId" TEXT;
