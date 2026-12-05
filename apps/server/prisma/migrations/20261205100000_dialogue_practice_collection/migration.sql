ALTER TABLE "PracticeAttempt" ADD COLUMN "flowVersion" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "PracticeAttempt" ALTER COLUMN "flowVersion" SET DEFAULT 2;
ALTER TABLE "PracticeAnswer" ADD COLUMN "assessment" JSONB;
ALTER TABLE "CollectionEntry" ADD COLUMN "collectionKey" TEXT;
ALTER TABLE "CollectionEntry" ADD COLUMN "source" JSONB;
UPDATE "CollectionEntry" SET "collectionKey" = "subjectId";
ALTER TABLE "CollectionEntry" ALTER COLUMN "collectionKey" SET NOT NULL;
DROP INDEX "CollectionEntry_userId_subjectId_key";
CREATE UNIQUE INDEX "CollectionEntry_userId_collectionKey_key" ON "CollectionEntry"("userId", "collectionKey");
