-- CreateTable
CREATE TABLE "exclusion_rule" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" VARCHAR(80) NOT NULL,
    "country" VARCHAR(2),
    "region" VARCHAR(8),
    "city" VARCHAR(100),
    "device" VARCHAR(16),
    "browser" VARCHAR(32),
    "os" VARCHAR(32),
    "paths" VARCHAR(512)[] DEFAULT ARRAY[]::VARCHAR(512)[],
    "only_paths" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "exclusion_rule_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "exclusion_rule_project_id_active_idx" ON "exclusion_rule"("project_id", "active");

-- AddForeignKey
ALTER TABLE "exclusion_rule" ADD CONSTRAINT "exclusion_rule_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "exclusion_rule" ADD CONSTRAINT "exclusion_rule_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "hub_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
