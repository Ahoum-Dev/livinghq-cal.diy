-- CreateTable
CREATE TABLE "LivingHQMembership" (
    "id" SERIAL NOT NULL,
    "server" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "orgKey" TEXT NOT NULL,
    "orgName" TEXT,
    "personId" TEXT NOT NULL,
    "userId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "removedAt" TIMESTAMP(3),

    CONSTRAINT "LivingHQMembership_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LivingHQMembership_userId_idx" ON "LivingHQMembership"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "LivingHQMembership_server_orgId_userId_key" ON "LivingHQMembership"("server", "orgId", "userId");

-- AddForeignKey
ALTER TABLE "LivingHQMembership" ADD CONSTRAINT "LivingHQMembership_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
